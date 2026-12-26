import { describe, expect, it, vi } from 'vitest'
import { ListenSession, TTS_MAX_CONSECUTIVE_FAILURES } from '../../../packages/client/src/tts/listen-session.js'
import { AudioGraphPlayer } from '../../../packages/client/src/tts/audio-graph.js'
import { FakeAudio } from './tts-fakes.js'
import { deferred } from '../../support/async.js'
import { ttsAudioUrl } from '@dsh-novel/shared/wire.js'
import type { Debounced, ListenPlatform, TtsDefaults } from '../../../packages/client/src/tts/listen-session.js'
import type {
  FragmentPlayback,
  FragmentPlaybackHandlers,
  FragmentPlaybackOptions,
  FragmentSynthesizer,
  PlaybackBranch,
} from '../../../packages/client/src/tts/output-contract.js'
import type {
  ChapterEntry,
  ShelfEntry,
  SynthesisReceipt,
  SynthesisRequest,
  TtsChapterPlan,
  TtsBookCastView,
  TtsEngineTier,
  TtsPlanFragment,
} from '@dsh-novel/shared/wire.js'

/**
 * 会话集成：章计划在场时走分片图；活片只推进 paragraphIndex（正文高亮零改动）；
 * 单片降级回执记黄标但**不**递增连败计数（不变量 7）。
 */

function fragment(patch: Partial<TtsPlanFragment> = {}): TtsPlanFragment {
  return {
    id: 'ch0:p0:f0',
    paragraphIndex: 0,
    fragmentIndex: 0,
    charStart: 0,
    charEnd: 4,
    text: '第一段。',
    kind: 'narration',
    speakerId: 'narrator',
    speakerName: 'narrator',
    emotionTag: 'neutral',
    pauseBeforeMs: 0,
    pauseAfterMs: 150,
    confidence: 1,
    ...patch,
  }
}

function castViewOf(over: Partial<TtsBookCastView> = {}): TtsBookCastView {
  return {
    identity: { key: 'id-book', title: '书', author: '作者', schemaVersion: 1 },
    storageKey: 'id-book',
    graphRevision: 1,
    mode: 'multi',
    narratorVoiceId: null,
    entities: [],
    constraints: [],
    chaptersRecorded: 0,
    titleRewriteSuggestions: [],
    ...over,
  }
}

interface CastGate {
  bookKey: string
  engineId: string
  voice?: string | null
  mode?: string
  release: (view?: TtsBookCastView) => void
  fail: (error: Error) => void
}

function gatedSaveCast(gates: CastGate[]): ListenPlatform['saveCast'] {
  return (input) =>
    new Promise<TtsBookCastView>((resolve, reject) => {
      gates.push({
        bookKey: input.bookKey,
        engineId: input.engineId,
        ...(input.narratorVoiceId === undefined ? {} : { voice: input.narratorVoiceId }),
        ...(input.mode === undefined ? {} : { mode: input.mode }),
        release: (view) => resolve(view ?? castViewOf({ narratorVoiceId: input.narratorVoiceId ?? null })),
        fail: reject,
      })
    })
}

class FakeFragmentPlayer implements FragmentPlayback {
  handlers: FragmentPlaybackHandlers | null = null
  synthesize: FragmentSynthesizer | null = null
  options: FragmentPlaybackOptions | null = null
  starts: { fragments: readonly TtsPlanFragment[]; startIndex: number }[] = []
  pauses = 0
  stops = 0
  replaced: (readonly TtsPlanFragment[])[] = []

  play(
    fragments: readonly TtsPlanFragment[],
    startIndex: number,
    synthesize: FragmentSynthesizer,
    handlers: FragmentPlaybackHandlers,
    options: FragmentPlaybackOptions,
  ): void {
    this.starts.push({ fragments, startIndex })
    this.synthesize = synthesize
    this.handlers = handlers
    this.options = options
  }

  replacePending(fragments: readonly TtsPlanFragment[]): readonly TtsPlanFragment[] {
    this.replaced.push(fragments)
    return fragments
  }

  pause(): boolean {
    this.pauses += 1
    return true
  }
  resume(): void {
    /* 记录用 */
  }
  stop(): void {
    this.stops += 1
  }
  dispose(): void {
    /* 记录用 */
  }
  setVolume(): void {
    /* 记录用 */
  }
  setPlaybackRate(rate: number): void {
    this.rateChanges.push(rate)
  }
  readonly rateChanges: number[] = []
}

class FakeBytesBranch implements PlaybackBranch {
  readonly capabilities = {
    segmentProgress: true,
    prefetch: true,
    receiptResume: true,
    selfHeal: true,
    voiceTable: 'engine' as const,
  }
  readonly fragments: FragmentPlayback
  readonly starts: Array<{ index: number; text: string }> = []
  stops = 0

  constructor(fragments: FragmentPlayback) {
    this.fragments = fragments
  }

  ready(): true {
    return true
  }

  start(job: { index: number; text: string }): 'started' {
    this.starts.push({ index: job.index, text: job.text })
    return 'started'
  }

  resume(): boolean {
    return false
  }
  yieldForLoad(): void {
    /* 无介质 */
  }
  pause(): void {
    /* 无介质 */
  }
  stop(): void {
    this.stops += 1
  }
  release(): void {
    /* 无介质 */
  }
  setVolume(): void {
    /* 无介质 */
  }
  invalidate(): void {
    /* 无介质 */
  }
  preload(): void {
    /* 无介质 */
  }
  dropPreload(): void {
    /* 无介质 */
  }
  held(): boolean {
    return false
  }
}

function debounce<A extends unknown[]>(fn: (...args: A) => void): Debounced<A> {
  return Object.assign(
    (...args: A) => {
      fn(...args)
    },
    { flush: () => undefined, cancel: () => undefined },
  )
}

function planOf(): TtsChapterPlan {
  const fragments = [
    fragment(),
    fragment({
      id: 'ch0:p1:f0',
      paragraphIndex: 1,
      fragmentIndex: 1,
      charStart: 0,
      charEnd: 4,
      text: '第二段。',
      kind: 'dialogue',
      speakerId: 's1',
      speakerName: '林三',
      voiceId: 'v2',
      instruction: 'angry',
    }),
  ]
  return {
    planKey: 'plan-1',
    planVersion: 1,
    bookKey: 'book-1',
    identityKey: 'identity-1',
    chapterIndex: 0,
    effectiveTier: 'T1',
    mode: 'multi',
    profileFingerprint: 'fp',
    fragments,
    castSummary: [],
    generatedAt: 1,
  }
}

function setup(
  planQueue: Array<TtsChapterPlan | Promise<TtsChapterPlan>> = [],
  overrides: {
    fragments?: FragmentPlayback
    fetchUnits?: (sourceId: string, bookKey: string, chapterIndex: number) => Promise<string[]>
    narratorOf?: NonNullable<ListenPlatform['narratorOf']>
    engineTierOf?: (engineId: string) => TtsEngineTier | null
    saveCast?: ListenPlatform['saveCast']
  } = {},
): {
  session: ListenSession
  player: FakeFragmentPlayer
  branch: FakeBytesBranch
  synthCalls: SynthesisRequest[]
  plans: () => number
} {
  const player = new FakeFragmentPlayer()
  const branch = new FakeBytesBranch(overrides.fragments ?? player)
  const synthCalls: SynthesisRequest[] = []
  let planCalls = 0
  const chapters: ChapterEntry[] = [
    { name: '第一章', url: 'u1' },
    { name: '第二章', url: 'u2' },
    { name: '第三章', url: 'u3' },
  ]
  const defaults: TtsDefaults = {
    engineId: 'http:plan',
    rate: 1,
    volume: 0.8,
    prefetchParagraphs: 0,
  }
  const platform: ListenPlatform = {
    fetchChapters: async () => chapters,
    fetchUnits: overrides.fetchUnits ?? (async () => ['第一段。', '第二段。']),
    narratorOf: overrides.narratorOf ?? (async () => undefined),
    ...(overrides.engineTierOf === undefined ? {} : { engineTierOf: overrides.engineTierOf }),
    shelfEntryOf: async (): Promise<ShelfEntry | null> => null,
    saveListen: async () => undefined,
    saveProgress: async () => undefined,
    saveCast: overrides.saveCast ?? (async () => castViewOf()),
    synthesize: async (req): Promise<SynthesisReceipt> => {
      synthCalls.push(req)
      // 每发一个唯一键：同文同参的复用归回执缓存，测试要能看见「真的合成过几发」。
      return { key: `k${synthCalls.length}`, playbackRate: 1 }
    },
    fetchPlan: async () => {
      planCalls += 1
      return planQueue.shift() ?? planOf()
    },
    branches: {
      branch: () => branch,
      held: () => false,
      pauseAll: () => undefined,
      stopAll: () => undefined,
      releaseAll: () => undefined,
    },
    now: () => 1_700_000_000_000,
    after: () => () => undefined,
    watchPageHide: () => () => undefined,
    debounce,
    defaults: () => defaults,
  }
  return { session: new ListenSession(platform), player, branch, synthCalls, plans: () => planCalls }
}

function directorPlan(version: number, pending: boolean, lastSpeaker: string): TtsChapterPlan {
  const base = planOf()
  const fragments = Array.from({ length: 5 }, (_, index) =>
    fragment({
      id: `ch0:p${index}:f0`,
      paragraphIndex: index,
      fragmentIndex: index,
      text: `第${index + 1}段。`,
      speakerId: index === 4 ? lastSpeaker : 'narrator',
      speakerName: index === 4 ? lastSpeaker : 'narrator',
      confidence: index === 4 ? 0.5 : 1,
      isLowConfidence: index === 4,
    }),
  )
  return { ...base, planVersion: version, directorPending: pending, fragments }
}

function dialoguePlan(units: string[], speaker: 'A' | 'B' | 'C'): TtsChapterPlan {
  return {
    ...planOf(),
    planVersion: speaker === 'A' ? 1 : 2,
    directorPending: speaker === 'A',
    fragments: units.map((text, i) =>
      fragment({
        id: `ch0:p${i}:f0`,
        text,
        paragraphIndex: i,
        charEnd: text.length,
        kind: 'dialogue',
        speakerId: speaker,
        speakerName: speaker,
        voiceId: speaker,
        emotionTag: speaker === 'A' ? 'neutral' : 'happy',
      }),
    ),
  }
}

/** 单声模式的计划：服务端按档位钳成 T0（每段一条整段旁白），会话应退回逐段而不是丢掉计划。 */
function singlePlan(): TtsChapterPlan {
  return {
    ...planOf(),
    effectiveTier: 'T0',
    mode: 'single',
    fragments: [fragment(), fragment({ id: 'ch0:p1:f0', paragraphIndex: 1, fragmentIndex: 1, text: '第二段。' })],
  }
}

/** 可控的计划回包：每次 fetchPlan 挂在队列里，由用例按发出顺序/参数决定交付时机。 */
interface PlanGate {
  engineId: string
  chapterIndex: number
  voice: string | null
  release: (plan: TtsChapterPlan) => void
}

function planOfChapter(chapterIndex: number, tag: string, dialogueVoice: string): TtsChapterPlan {
  const base = planOf()
  return {
    ...base,
    planKey: `plan-${tag}`,
    chapterIndex,
    fragments: base.fragments.map((row, index) =>
      index === 0
        ? { ...row, id: `ch${chapterIndex}:p0:f0` }
        : { ...row, id: `ch${chapterIndex}:p1:f0`, voiceId: dialogueVoice },
    ),
  }
}

function gatedSession(): {
  session: ListenSession
  player: FakeFragmentPlayer
  branch: FakeBytesBranch
  gates: PlanGate[]
  castGates: CastGate[]
  synthCalls: SynthesisRequest[]
  gate: (engineId: string, chapterIndex: number, voice?: string | null) => PlanGate
  castGate: (engineId: string, voice?: string | null) => CastGate
  /** 只挂起下一次正文拉取（不按章号），返回放行函数（模拟换章正文在途的窗口）。 */
  holdNextFetch: () => () => void
} {
  const player = new FakeFragmentPlayer()
  const branch = new FakeBytesBranch(player)
  const synthCalls: SynthesisRequest[] = []
  const gates: PlanGate[] = []
  const castGates: CastGate[] = []
  const fetchGates: Promise<void>[] = []
  const session = new ListenSession({
    fetchChapters: async () => [
      { name: '第一章', url: 'u1' },
      { name: '第二章', url: 'u2' },
      { name: '第三章', url: 'u3' },
    ],
    fetchUnits: async () => {
      const next = fetchGates.shift()
      if (next !== undefined) await next
      return ['第一段。', '第二段。']
    },
    narratorOf: async (_bookKey, engineId) =>
      engineId === 'http:a' ? 'a-narrator' : engineId === 'http:b' ? 'b-narrator' : undefined,
    shelfEntryOf: async () => null,
    saveListen: async () => undefined,
    saveProgress: async () => undefined,
    saveCast: (input) =>
      new Promise<TtsBookCastView>((resolve, reject) => {
        castGates.push({
          bookKey: input.bookKey,
          engineId: input.engineId,
          ...(input.narratorVoiceId === undefined ? {} : { voice: input.narratorVoiceId }),
          ...(input.mode === undefined ? {} : { mode: input.mode }),
          release: (view) => resolve(view ?? castViewOf({ narratorVoiceId: input.narratorVoiceId ?? null })),
          fail: reject,
        })
      }),
    synthesize: async (req) => {
      synthCalls.push(req)
      return { key: `k${synthCalls.length}`, playbackRate: 1 }
    },
    fetchPlan: (p) =>
      new Promise<TtsChapterPlan>((resolve) => {
        gates.push({ engineId: p.engineId, chapterIndex: p.chapterIndex, voice: p.voice, release: resolve })
      }),
    branches: {
      branch: () => branch,
      held: () => false,
      pauseAll: () => undefined,
      stopAll: () => undefined,
      releaseAll: () => undefined,
    },
    now: () => 1_700_000_000_000,
    after: () => () => undefined,
    watchPageHide: () => () => undefined,
    debounce,
    defaults: () => ({ engineId: 'http:a', rate: 1, volume: 0.8, prefetchParagraphs: 0 }),
  })
  return {
    session,
    player,
    branch,
    gates,
    castGates,
    synthCalls,
    castGate: (engineId, voice) => {
      const found = castGates.find((row) => row.engineId === engineId && (voice === undefined || row.voice === voice))
      if (found === undefined) throw new Error(`没有 ${engineId} 的选角保存请求`)
      return found
    },
    holdNextFetch: () => {
      let release = (): void => {
        throw new Error('正文闸未就绪')
      }
      fetchGates.push(
        new Promise<void>((resolve) => {
          release = resolve
        }),
      )
      return release
    },
    gate: (engineId, chapterIndex, voice) => {
      const found = gates.find(
        (row) =>
          row.engineId === engineId &&
          row.chapterIndex === chapterIndex &&
          (voice === undefined || row.voice === voice),
      )
      if (found === undefined) throw new Error(`没有 ${engineId} 第 ${chapterIndex} 章的计划请求`)
      return found
    },
  }
}

const tick = (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, 0)
  })

describe('ListenSession × 章计划：分片推进与不变量 7', () => {
  it('清单档位为 T0 时不拉章计划，按整段路径出声', async () => {
    const h = setup([], { engineTierOf: () => 'T0' })
    await h.session.startListening({
      sourceId: 's1',
      bookKey: 'book-1',
      title: '书',
      chapterIndex: 0,
      paragraphIndex: 0,
      engineId: 'http:plan',
      voice: 'narrator',
    })
    expect(h.plans(), 'T0 无可分片计划：请求本身就不该发').toBe(0)
    expect(h.player.starts, '不交给分片图').toHaveLength(0)
    expect(h.branch.starts.length, '按整段路径合成').toBeGreaterThan(0)
  })

  it('计划在场时把片单交给分片图，并从阅读段落对应的片起播', async () => {
    const h = setup()
    await h.session.startListening({
      sourceId: 's1',
      bookKey: 'book-1',
      title: '书',
      chapterIndex: 0,
      paragraphIndex: 1,
      engineId: 'http:plan',
      voice: 'narrator',
    })
    expect(h.plans()).toBe(1)
    expect(h.player.starts).toHaveLength(1)
    expect(h.player.starts[0]?.startIndex).toBe(1) // 第一个 paragraphIndex >= 1 的片
    expect(h.player.starts[0]?.fragments).toHaveLength(2)
    expect(h.branch.starts, '计划在场时不再逐段整段合成').toHaveLength(0)
    expect(h.player.options?.playbackRate).toBe(1)
  })

  it('活片只推进 paragraphIndex/字数原料；degraded 记黄标且 consecutiveFailures 保持 0', async () => {
    const h = setup()
    await h.session.startListening({
      sourceId: 's1',
      bookKey: 'book-1',
      title: '书',
      chapterIndex: 0,
      paragraphIndex: 0,
      engineId: 'http:plan',
      voice: 'narrator',
    })
    const handlers = h.player.handlers
    if (handlers === null) throw new Error('分片图未接到回调')
    handlers.onFragmentActive(1, 1)
    expect(h.session.state.get().paragraphIndex).toBe(1)
    expect(h.session.state.get().completedChars).toBeGreaterThan(0)
    expect(h.session.state.get().totalChars).toBeGreaterThan(0)

    handlers.onDegraded(1, { reason: 'HTTP 400: invalid voice', fellBackToNarrator: true, usedVoice: 'narrator' })
    const st = h.session.state.get()
    expect(st.degraded?.fellBackToNarrator).toBe(true)
    expect(st.activeDegradedReason, '当前活片的黄标可见').toBe('HTTP 400: invalid voice')
    expect(st.consecutiveFailures, '降级绝不递增连败').toBe(0)
    expect(st.halt, '降级不触发停机').toBeNull()

    // 预取先到的降级不算当前片：换到该片开口时才上屏
    handlers.onFragmentActive(0, 0)
    expect(h.session.state.get().activeDegradedReason, '切回未降级的片：黄标落下').toBeNull()
    handlers.onDegraded(0, { reason: 'future', fellBackToNarrator: true })
    expect(h.session.state.get().activeDegradedReason, '当前片自己的降级才上屏').toBe('future')
  })

  it('refreshPlan：重取本章计划、从当前段重排，不换章也不丢位置', async () => {
    const h = setup()
    await h.session.startListening({
      sourceId: 's1',
      bookKey: 'book-1',
      title: '书',
      chapterIndex: 0,
      paragraphIndex: 0,
      engineId: 'http:plan',
      voice: 'narrator',
    })
    const handlers = h.player.handlers
    if (handlers === null) throw new Error('分片图未接到回调')
    handlers.onFragmentActive(1, 1)
    const before = h.plans()
    await h.session.refreshPlan()
    expect(h.plans(), '重取了本章计划').toBe(before + 1)
    expect(h.player.starts.at(-1)?.startIndex, '从当前段对应片重排').toBe(1)
    expect(h.session.state.get()).toMatchObject({ chapterIndex: 0, paragraphIndex: 1, active: true })
  })

  it('分片合成请求带 speakerId / instruction / fallbackVoice（角色音色与旁白兜底）', async () => {
    const h = setup()
    await h.session.startListening({
      sourceId: 's1',
      bookKey: 'book-1',
      title: '书',
      chapterIndex: 0,
      paragraphIndex: 0,
      engineId: 'http:plan',
      voice: 'narrator',
    })
    const synth = h.player.synthesize
    if (synth === null) throw new Error('分片合成面未接到')
    const fragments = h.player.starts[0]?.fragments
    if (fragments === undefined) throw new Error('片单未交给图')
    await synth(fragments[1] as TtsPlanFragment, 1, new AbortController().signal)
    expect(h.synthCalls).toHaveLength(1)
    expect(h.synthCalls[0]).toMatchObject({
      engineId: 'http:plan',
      text: '第二段。',
      voice: 'v2',
      instruction: 'angry',
      fallbackVoice: 'narrator',
      speakerId: 's1',
    })
  })

  it.each([4, 10])('导演复核后角色提示逐片匹配实际合成，包含已派发前缀（共 %i 片）', async (length) => {
    const units = Array.from({ length }, (_, i) => `第${i}段，${'文字'.repeat(10)}。`)
    const audio = Object.assign(new FakeAudio(), { playbackRate: 1 })
    const graph = new AudioGraphPlayer({ context: () => null, createAudioElement: () => audio })
    const h = setup([dialoguePlan(units, 'A'), dialoguePlan(units, 'B'), planOfChapter(1, 'next', 'C')], {
      fragments: graph,
      fetchUnits: async () => units,
    })
    await h.session.startListening({
      sourceId: 's1',
      bookKey: 'book-1',
      title: '书',
      chapterIndex: 0,
      paragraphIndex: 0,
      engineId: 'http:plan',
      voice: 'narrator',
    })
    for (let i = 0; i < length; i++) {
      if (i > 0) audio.fireEnded()
      await tick()
      expect(h.plans()).toBe(i < 2 ? 1 : 2)
      const request = h.synthCalls[i]
      expect(request?.text).toBe(units[i])
      expect(h.session.state.get()).toMatchObject({
        paragraphIndex: i,
        activeFragmentText: units[i],
        activeSpeakerId: request?.speakerId,
        activeSpeakerName: request?.voice,
        activeEmotionTag: request?.speakerId === 'A' ? 'neutral' : 'happy',
      })
    }
    expect(h.synthCalls).toHaveLength(length)
    expect(h.synthCalls[3]?.speakerId).toBe('A')
    expect(h.synthCalls.at(-1)?.speakerId).toBe(length === 4 ? 'A' : 'B')
    await h.session.jumpToChapter(1)
    await tick()
    expect(h.session.state.get()).toMatchObject({
      chapterIndex: 1,
      activeFragmentId: 'ch1:p0:f0',
      activeSpeakerId: null,
    })
    graph.dispose()
  })

  it('导演复核期间回跳，旧图的回包作废，新复核保留回跳前已经合成的声线', async () => {
    const units = Array.from({ length: 12 }, (_, i) => `第${i}段，${'文字'.repeat(17)}。`)
    const stale = deferred<TtsChapterPlan>()
    const audio = Object.assign(new FakeAudio(), { playbackRate: 1 })
    const graph = new AudioGraphPlayer({ context: () => null, createAudioElement: () => audio })
    const h = setup([dialoguePlan(units, 'A'), stale.promise, dialoguePlan(units, 'C')], {
      fragments: graph,
      fetchUnits: async () => units,
    })
    await h.session.startListening({
      sourceId: 's1',
      bookKey: 'book-1',
      title: '书',
      chapterIndex: 0,
      paragraphIndex: 0,
      engineId: 'http:plan',
      voice: 'narrator',
    })
    await tick()
    for (let i = 1; i <= 4; i++) {
      audio.fireEnded()
      await tick()
    }
    expect(h.plans()).toBe(2)
    const issued = h.synthCalls.length
    expect(issued).toBeGreaterThan(5)
    expect(issued).toBeLessThan(units.length)
    h.session.seekParagraph(0)
    await tick()
    stale.resolve(dialoguePlan(units, 'B'))
    for (let i = 0; i < units.length; i++) {
      if (i > 0) audio.fireEnded()
      await tick()
      // 合成桩按请求顺序发唯一键；已合成的片原键复用，尚未派发的片只认新图的复核。
      expect(audio.src).toBe(ttsAudioUrl(`k${i + 1}`))
      const speaker = i < issued ? 'A' : 'C'
      expect(h.synthCalls[i]).toMatchObject({ text: units[i], speakerId: speaker, voice: speaker })
      expect(h.session.state.get()).toMatchObject({
        paragraphIndex: i,
        activeSpeakerId: speaker,
        activeSpeakerName: speaker,
        activeEmotionTag: speaker === 'A' ? 'neutral' : 'happy',
      })
    }
    expect(h.plans()).toBe(3)
    expect(h.synthCalls).toHaveLength(units.length)
    graph.dispose()
  })

  it('directorPending：回执没抬 planVersion 就不换队列（旧回执不覆盖在播片单）', async () => {
    const initial = directorPlan(1, true, 'narrator')
    const stale = directorPlan(1, false, 's1')
    const h = setup([initial, stale])
    await h.session.startListening({
      sourceId: 's1',
      bookKey: 'book-1',
      title: '书',
      chapterIndex: 0,
      paragraphIndex: 0,
      engineId: 'http:plan',
      voice: 'narrator',
    })
    const handlers = h.player.handlers
    if (handlers === null) throw new Error('分片图未接到回调')
    handlers.onFragmentActive(2, 1)
    await tick()
    expect(h.plans()).toBe(2)
    expect(h.player.replaced, '版本没变 = 同一份规则版，不碰队列').toHaveLength(0)
  })
})

describe('ListenSession × 模式切换：单声 / 多声双向都生效', () => {
  it('T2 引擎选单声：当前会话退回整段；再选多声从整段升回分片', async () => {
    const h = setup([planOf(), singlePlan(), planOf()])
    await h.session.startListening({
      sourceId: 's1',
      bookKey: 'book-1',
      title: '书',
      chapterIndex: 0,
      paragraphIndex: 0,
      engineId: 'http:plan',
      voice: 'narrator',
    })
    const handlers = h.player.handlers
    if (handlers === null) throw new Error('分片图未接到回调')
    handlers.onFragmentActive(1, 1)
    expect(h.player.starts, '起播走分片').toHaveLength(1)

    await h.session.refreshPlan()
    expect(h.session.state.get()).toMatchObject({ effectiveTier: 'T0', activeMode: 'single' })
    expect(h.player.stops, '当前图被停掉').toBeGreaterThan(0)
    expect(h.branch.starts.at(-1), '当前段按整段念（逐段）').toMatchObject({ index: 1 })

    await h.session.refreshPlan()
    expect(h.session.state.get()).toMatchObject({ effectiveTier: 'T1', activeMode: 'multi' })
    expect(h.player.starts, '升回多声：重新交给分片图').toHaveLength(2)
    expect(h.branch.stops, '旧的 介质先收口，不能与分片图叠音').toBeGreaterThan(0)
  })

  it('首播计划就是单声：不交给分片图，直接走 整段', async () => {
    const h = setup([singlePlan()])
    await h.session.startListening({
      sourceId: 's1',
      bookKey: 'book-1',
      title: '书',
      chapterIndex: 0,
      paragraphIndex: 0,
      engineId: 'http:plan',
      voice: 'narrator',
    })
    expect(h.player.starts, 'T0 计划没有可播放分片').toHaveLength(0)
    expect(h.branch.starts.at(-1)).toMatchObject({ index: 0 })
    expect(h.session.state.get()).toMatchObject({ effectiveTier: 'T0', activeMode: 'single' })
  })
})

describe('ListenSession × 分片回执身份：段内片序不参与键', () => {
  it('每段只有 f0 的典型计划逐片各合成一发，不把整章折成同一句', async () => {
    const h = setup()
    await h.session.startListening({
      sourceId: 's1',
      bookKey: 'book-1',
      title: '书',
      chapterIndex: 0,
      paragraphIndex: 0,
      engineId: 'http:plan',
      voice: 'narrator',
    })
    const synth = h.player.synthesize
    if (synth === null) throw new Error('分片图未接到合成面')
    const signal = new AbortController().signal
    // 真实计划的 `fragmentIndex` 是段内序号：每段只有一片时全是 0，回执键必须用数组下标。
    const first = fragment({ id: 'ch0:p0:f0', paragraphIndex: 0, fragmentIndex: 0, text: '甲句。' })
    const second = fragment({ id: 'ch0:p1:f0', paragraphIndex: 1, fragmentIndex: 0, text: '乙句。' })
    const firstReceipt = await synth(first, 0, signal)
    const secondReceipt = await synth(second, 1, signal)

    expect(
      h.synthCalls.map((call) => call.text),
      '两段都真的发去合成',
    ).toEqual(['甲句。', '乙句。'])
    expect(secondReceipt.key).not.toBe(firstReceipt.key)
  })
})

describe('ListenSession × 分片暂停：参数变更后不可哑火', () => {
  it('暂停中改语速：续听按新参数重新排片（不会第一下无声）', async () => {
    const h = setup()
    await h.session.startListening({
      sourceId: 's1',
      bookKey: 'book-1',
      title: '书',
      chapterIndex: 0,
      paragraphIndex: 0,
      engineId: 'http:plan',
      voice: 'narrator',
    })
    const handlers = h.player.handlers
    if (handlers === null) throw new Error('分片图未接到回调')
    handlers.onFragmentActive(0, 0)
    h.session.pauseListening()
    h.session.setListenRate(1.5)
    const startsBefore = h.player.starts.length

    h.session.resumeListening()
    expect(h.player.starts, '续听重新交给分片图（而不是 resume 一个已 stop 的空图）').toHaveLength(startsBefore + 1)
  })
})

describe('ListenSession × 单片失败半径：预取失败不打断在播片', () => {
  it('预取片失败只剪那一片：不重排、不计连败；当前片失败才走段失败径', async () => {
    const h = setup()
    await h.session.startListening({
      sourceId: 's1',
      bookKey: 'book-1',
      title: '书',
      chapterIndex: 0,
      paragraphIndex: 0,
      engineId: 'http:plan',
      voice: 'narrator',
    })
    const handlers = h.player.handlers
    if (handlers === null) throw new Error('分片图未接到回调')
    handlers.onFragmentActive(0, 0)
    const stopsBefore = h.player.stops

    handlers.onError(1, new Error('prefetch synth failed'))
    expect(h.session.state.get().consecutiveFailures, '预取失败不计连败').toBe(0)
    expect(h.player.stops, '不为预取失败停正在响的图').toBe(stopsBefore)
    expect(h.session.state.get().playing, '当前片照常在放').toBe(true)

    handlers.onError(0, new Error('current synth failed'))
    expect(h.session.state.get().consecutiveFailures).toBe(1)
    expect(h.player.stops).toBe(stopsBefore + 1)
    expect(h.player.starts, '从下一片重排').toHaveLength(2)
  })
})

describe('ListenSession 回归：分片倍率基线 / 引擎切换清理 / 暂停竞态 / activeFragmentText', () => {
  it('1.5x 起播仍传 options.playbackRate=1，防抖期间改语速实时缩放且不切断正在播的分片', async () => {
    const player = new FakeFragmentPlayer()
    const branch = new FakeBytesBranch(player)
    const pendingFlushes: Array<() => void> = []
    const deferredDebounce = <A extends unknown[]>(fn: (...args: A) => void): Debounced<A> => {
      let lastArgs: A | null = null
      return Object.assign(
        (...args: A) => {
          lastArgs = args
          pendingFlushes.push(() => {
            if (lastArgs !== null) fn(...lastArgs)
          })
        },
        {
          flush: () => {
            if (lastArgs !== null) fn(...lastArgs)
          },
          cancel: () => {
            lastArgs = null
          },
        },
      )
    }
    const defaults: TtsDefaults = { engineId: 'http:plan', rate: 1.5, volume: 0.8, prefetchParagraphs: 0 }
    const session = new ListenSession({
      fetchChapters: async () => [{ name: '第一章', url: 'u1' }],
      fetchUnits: async () => ['第一段。', '第二段。'],
      narratorOf: async () => undefined,
      shelfEntryOf: async () => null,
      saveListen: async () => undefined,
      saveProgress: async () => undefined,
      saveCast: async () => castViewOf(),
      synthesize: async () => ({ key: 'k1', playbackRate: 1 }),
      fetchPlan: async () => planOf(),
      branches: {
        branch: () => branch,
        held: () => false,
        pauseAll: () => undefined,
        stopAll: () => undefined,
        releaseAll: () => undefined,
      },
      now: () => 1_700_000_000_000,
      after: () => () => undefined,
      watchPageHide: () => () => undefined,
      debounce: deferredDebounce,
      defaults: () => defaults,
    })

    await session.startListening({
      sourceId: 's1',
      bookKey: 'book-1',
      title: '书',
      chapterIndex: 0,
      paragraphIndex: 0,
      engineId: 'http:plan',
      voice: 'narrator',
    })
    expect(player.options?.playbackRate).toBe(1)

    player.handlers?.onFragmentActive(0, 0)
    expect(session.state.get().activeFragmentText).toBe('第一段。')

    const stopsBefore = player.stops
    session.setListenRate(1.8)
    expect(player.stops, '防抖尚未落地，不直接 stop 正在响的分片').toBe(stopsBefore)
    expect(player.rateChanges.at(-1)).toBeCloseTo(1.8 / 1.5, 5)
  })

  it('分片首片未开口即暂停：续播走重新排片并保持 loading，不被无条件清零', async () => {
    const h = setup()
    await h.session.startListening({
      sourceId: 's1',
      bookKey: 'book-1',
      title: '书',
      chapterIndex: 0,
      paragraphIndex: 0,
      engineId: 'http:plan',
      voice: 'narrator',
    })
    h.player.pause = () => false
    h.session.pauseListening()
    expect(h.session.state.get()).toMatchObject({ playing: false, loading: false })
    const startsBefore = h.player.starts.length
    h.session.resumeListening()
    expect(h.player.starts, '没有暂停游标：续播重新排片').toHaveLength(startsBefore + 1)
    expect(h.session.state.get().loading, '排片在途 loading 保持为真').toBe(true)
    h.player.handlers?.onFragmentActive(0, 0)
    expect(h.session.state.get()).toMatchObject({ playing: true, loading: false })
  })

  it('调速防抖窗内暂停：收图重排避免倍率叠加，重启前合成锚定旧基准', async () => {
    const player = new FakeFragmentPlayer()
    const branch = new FakeBytesBranch(player)
    const pendingFlushes: Array<() => void> = []
    const deferredDebounce = <A extends unknown[]>(fn: (...args: A) => void): Debounced<A> => {
      let lastArgs: A | null = null
      return Object.assign(
        (...args: A) => {
          lastArgs = args
          pendingFlushes.push(() => {
            if (lastArgs !== null) fn(...lastArgs)
          })
        },
        {
          flush: () => {
            if (lastArgs !== null) fn(...lastArgs)
          },
          cancel: () => {
            lastArgs = null
          },
        },
      )
    }
    const synthRates: number[] = []
    const defaults: TtsDefaults = { engineId: 'http:plan', rate: 1.5, volume: 0.8, prefetchParagraphs: 0 }
    const session = new ListenSession({
      fetchChapters: async () => [{ name: '第一章', url: 'u1' }],
      fetchUnits: async () => ['第一段。', '第二段。'],
      narratorOf: async () => undefined,
      shelfEntryOf: async () => null,
      saveListen: async () => undefined,
      saveProgress: async () => undefined,
      saveCast: async () => castViewOf(),
      synthesize: async (req) => {
        synthRates.push(req.rate)
        return { key: `k${synthRates.length}`, playbackRate: 1 }
      },
      fetchPlan: async () => planOf(),
      branches: {
        branch: () => branch,
        held: () => false,
        pauseAll: () => undefined,
        stopAll: () => undefined,
        releaseAll: () => undefined,
      },
      now: () => 1_700_000_000_000,
      after: () => () => undefined,
      watchPageHide: () => () => undefined,
      debounce: deferredDebounce,
      defaults: () => defaults,
    })
    await session.startListening({
      sourceId: 's1',
      bookKey: 'book-1',
      title: '书',
      chapterIndex: 0,
      paragraphIndex: 0,
      engineId: 'http:plan',
      voice: 'narrator',
    })
    player.handlers?.onFragmentActive(0, 0)

    session.setListenRate(1.8)
    const first = player.starts.at(-1)?.fragments[0]
    if (first === undefined || player.synthesize === null) throw new Error('分片合成面未接到')
    await player.synthesize(first, 0, new AbortController().signal)
    expect(synthRates.at(-1), '防抖落地前新合成仍锚定旧基准').toBeCloseTo(1.5, 5)
    expect(pendingFlushes.length, '防抖重启在途').toBeGreaterThan(0)

    session.pauseListening()
    expect(player.stops, '语速已改而基准未换：暂停收图而不是保留相对倍率现场').toBeGreaterThan(0)
    const startsBefore = player.starts.length
    session.resumeListening()
    expect(player.starts, '续播走干净的 playFragments（重设基准与倍率）').toHaveLength(startsBefore + 1)
    expect(player.options?.playbackRate).toBe(1)
    await player.synthesize(first, 0, new AbortController().signal)
    expect(synthRates.at(-1), '重启后按新档基准合成').toBeCloseTo(1.8, 5)
  })

  it('setListenEngine 切换引擎停掉旧分支、清空活片文本，并按新引擎重取计划或退回整段/直出', async () => {
    const h = setup([planOf(), { ...planOf(), effectiveTier: 'T0', fragments: [] }])
    await h.session.startListening({
      sourceId: 's1',
      bookKey: 'book-1',
      title: '书',
      chapterIndex: 0,
      paragraphIndex: 0,
      engineId: 'http:plan',
      voice: 'narrator',
    })
    h.player.handlers?.onFragmentActive(0, 0)
    expect(h.session.state.get().activeFragmentText).toBe('第一段。')

    const stopsBefore = h.player.stops
    await h.session.setListenEngine('http:other')
    await vi.waitFor(() => expect(h.branch.starts.length).toBeGreaterThan(0))
    expect(h.player.stops).toBeGreaterThan(stopsBefore)
    expect(h.plans()).toBe(2)

    await h.session.setListenEngine('browser:local')
    expect(h.session.state.get().activeFragmentId).toBeNull()
    expect(h.session.state.get().activeFragmentText).toBeNull()
    expect(h.session.state.get().mode).toBe('direct')
  })

  it('refreshPlan 等待期间用户暂停：计划返回后不再起播', async () => {
    const player = new FakeFragmentPlayer()
    const branch = new FakeBytesBranch(player)
    const enteredSecondFetch: { fire: () => void } = { fire: () => undefined }
    const waitSecondFetch = new Promise<void>((resolve) => {
      enteredSecondFetch.fire = resolve
    })
    const gate: { release: (p: TtsChapterPlan) => void } = { release: () => undefined }
    const defaults: TtsDefaults = { engineId: 'http:plan', rate: 1, volume: 0.8, prefetchParagraphs: 0 }
    let fetchCount = 0
    const session = new ListenSession({
      fetchChapters: async () => [{ name: '第一章', url: 'u1' }],
      fetchUnits: async () => ['第一段。', '第二段。'],
      narratorOf: async () => undefined,
      shelfEntryOf: async () => null,
      saveListen: async () => undefined,
      saveProgress: async () => undefined,
      saveCast: async () => castViewOf(),
      synthesize: async () => ({ key: 'k1', playbackRate: 1 }),
      fetchPlan: () => {
        fetchCount += 1
        if (fetchCount === 1) return Promise.resolve(planOf())
        enteredSecondFetch.fire()
        return new Promise<TtsChapterPlan>((resolve) => {
          gate.release = resolve
        })
      },
      branches: {
        branch: () => branch,
        held: () => false,
        pauseAll: () => undefined,
        stopAll: () => undefined,
        releaseAll: () => undefined,
      },
      now: () => 1_700_000_000_000,
      after: () => () => undefined,
      watchPageHide: () => () => undefined,
      debounce,
      defaults: () => defaults,
    })

    await session.startListening({
      sourceId: 's1',
      bookKey: 'book-1',
      title: '书',
      chapterIndex: 0,
      paragraphIndex: 0,
      engineId: 'http:plan',
      voice: 'narrator',
    })
    expect(player.starts).toHaveLength(1)

    const refreshing = session.refreshPlan()
    await waitSecondFetch
    session.pauseListening()
    gate.release(planOf())
    await refreshing
    expect(session.state.get().playing).toBe(false)
    expect(player.starts).toHaveLength(1)
  })
})
describe('ListenSession × 分片模式跳段 / 换章（T11）', () => {
  const start = (session: ListenSession): Promise<void> =>
    session.startListening({
      sourceId: 's1',
      bookKey: 'book-1',
      title: '书',
      chapterIndex: 0,
      paragraphIndex: 0,
      engineId: 'http:plan',
      voice: 'narrator',
    })

  it('seekParagraph：停旧图、抬播放代际、从目标段对应的片重排', async () => {
    const h = setup()
    await start(h.session)
    const stops = h.player.stops
    h.session.seekParagraph(1)
    await tick()
    expect(h.player.stops, '旧图当场停').toBe(stops + 1)
    expect(h.player.starts.at(-1)?.startIndex, '从目标段对应的片重排').toBe(1)
    const st = h.session.state.get()
    expect(st.paragraphIndex).toBe(1)
    expect(st.activeFragmentId).toBeNull()
    expect(st.activeSpeakerId).toBeNull()
    expect(st.activeSpeakerName).toBeNull()
  })

  it('seekParagraph：落点夹紧到本章段域；同段落不重复重排', async () => {
    const h = setup()
    await start(h.session)
    const plays = h.player.starts.length

    h.session.seekParagraph(99)
    expect(h.session.state.get().paragraphIndex, '越界夹到末段').toBe(1)
    expect(h.player.starts).toHaveLength(plays + 1)

    h.session.seekParagraph(1)
    expect(h.player.starts, '同一段不重复重排').toHaveLength(plays + 1)

    h.session.seekParagraph(-3)
    expect(h.session.state.get().paragraphIndex, '负落点夹回首段').toBe(0)
    expect(h.player.starts).toHaveLength(plays + 2)
  })

  it('换章载入期间暂停：新章停在段首，不自动起播', async () => {
    const gate: { release: ((units: string[]) => void) | null } = { release: null }
    const h = setup([planOf(), planOf()], {
      fetchUnits: (_sourceId, _bookKey, chapter) =>
        chapter === 1
          ? new Promise<string[]>((resolve) => {
              gate.release = resolve
            })
          : Promise.resolve(['第一段。', '第二段。']),
    })
    await start(h.session)
    const jumping = h.session.jumpToChapter(1)
    await tick()
    h.session.pauseListening()
    const plays = h.player.starts.length
    if (gate.release === null) throw new Error('换章没有进入载入')
    gate.release(['新章一。', '新章二。'])
    await jumping
    expect(h.session.state.get()).toMatchObject({
      chapterIndex: 1,
      paragraphIndex: 0,
      active: true,
      playing: false,
      loading: false,
    })
    expect(h.player.starts, '载入期暂停后不自动起播').toHaveLength(plays)
  })

  it('连续换章：旧章晚到的载入不回写新章（loadSeq 作废）', async () => {
    const gates = new Map<number, (units: string[]) => void>()
    const h = setup([planOf(), planOf(), planOf()], {
      fetchUnits: (_sourceId, _bookKey, chapter) =>
        new Promise<string[]>((resolve) => {
          gates.set(chapter, resolve)
        }),
    })
    const starting = start(h.session)
    await tick()
    gates.get(0)?.(['第一段。', '第二段。'])
    await starting

    const first = h.session.jumpToChapter(1)
    await tick()
    const second = h.session.jumpToChapter(2)
    await tick()
    gates.get(2)?.(['新章一。', '新章二。'])
    await second
    expect(h.session.state.get().chapterIndex).toBe(2)

    gates.get(1)?.(['旧章一。', '旧章二。'])
    await first
    expect(h.session.state.get().chapterIndex, '晚到的旧章不回写').toBe(2)
  })

  it('载入失败：手动换章上抛，状态落回不在放且章节不前进', async () => {
    const h = setup([], {
      fetchUnits: (_sourceId, _bookKey, chapter) =>
        chapter === 1 ? Promise.reject(new Error('boom')) : Promise.resolve(['第一段。']),
    })
    await start(h.session)
    await expect(h.session.jumpToChapter(1)).rejects.toThrow()
    expect(h.session.state.get()).toMatchObject({ chapterIndex: 0, loading: false, playing: false })
  })

  it('N+1 预解析：开启预取且临近章尾时 fire-and-forget 预拉下一章计划（每章一次）', async () => {
    const player = new FakeFragmentPlayer()
    const branch = new FakeBytesBranch(player)
    const fetchPlanCalls: number[] = []
    const session = new ListenSession({
      fetchChapters: async () => [
        { name: '第一章', url: 'u1' },
        { name: '第二章', url: 'u2' },
      ],
      fetchUnits: async () => ['第一段。', '第二段。', '第三段。', '第四段。'],
      narratorOf: async () => undefined,
      shelfEntryOf: async () => null,
      saveListen: async () => undefined,
      saveProgress: async () => undefined,
      saveCast: async () => castViewOf(),
      synthesize: async () => ({ key: 'k1', playbackRate: 1 }),
      fetchPlan: async (p) => {
        fetchPlanCalls.push(p.chapterIndex)
        return {
          ...planOf(),
          chapterIndex: p.chapterIndex,
          fragments: [
            fragment({ id: `ch${p.chapterIndex}:p0:f0`, paragraphIndex: 0, fragmentIndex: 0 }),
            fragment({ id: `ch${p.chapterIndex}:p1:f0`, paragraphIndex: 1, fragmentIndex: 1 }),
            fragment({ id: `ch${p.chapterIndex}:p2:f0`, paragraphIndex: 2, fragmentIndex: 2 }),
            fragment({ id: `ch${p.chapterIndex}:p3:f0`, paragraphIndex: 3, fragmentIndex: 3 }),
          ],
        }
      },
      branches: {
        branch: () => branch,
        held: () => false,
        pauseAll: () => undefined,
        stopAll: () => undefined,
        releaseAll: () => undefined,
      },
      now: () => 1_700_000_000_000,
      after: () => () => undefined,
      watchPageHide: () => () => undefined,
      debounce,
      defaults: () => ({ engineId: 'http:plan', rate: 1, volume: 0.8, prefetchParagraphs: 5 }),
    })

    await session.startListening({
      sourceId: 's1',
      bookKey: 'book-1',
      title: '书',
      chapterIndex: 0,
      paragraphIndex: 0,
      engineId: 'http:plan',
      voice: 'narrator',
    })
    player.handlers?.onFragmentActive(0, 0)
    expect(fetchPlanCalls).toEqual([0, 1])

    player.handlers?.onFragmentActive(1, 1)
    player.handlers?.onFragmentActive(2, 2)
    expect(fetchPlanCalls, '同章内不重复预拉下一章').toEqual([0, 1])
  })
})

it('起播与换源读取当前目录的旁白，不向别的引擎传递同名音色', async () => {
  const h = setup([], { engineTierOf: () => 'T0', narratorOf: async (_, id) => (id === 'http:a' ? '甲' : '乙') })
  await h.session.startListening({
    sourceId: 's1',
    bookKey: 'book-1',
    title: '书',
    chapterIndex: 0,
    paragraphIndex: 0,
    engineId: 'http:a',
  })
  expect(h.session.state.get().voice).toBe('甲')
  await h.session.setListenEngine('http:b')
  expect(h.session.state.get().voice).toBe('乙')
  await h.session.setListenEngine('http:a')
  expect(h.session.state.get().voice).toBe('甲')
  h.session.stopListening()
})

it('setListenEngine 等待 gate 期间切换另一引擎时，旧 gate 失败不抛错且不回写；stop/start 后旧切换作废', async () => {
  let resolveGate: (ok: boolean) => void = () => undefined
  const gatePromise = new Promise<boolean>((resolve) => {
    resolveGate = resolve
  })
  let resolveNarrator: (voice: string | undefined) => void = () => undefined
  const narratorPromise = new Promise<string | undefined>((resolve) => {
    resolveNarrator = resolve
  })
  const player = new FakeFragmentPlayer()
  const branch = new FakeBytesBranch(player)
  const slowDirect = new FakeBytesBranch(player)
  Object.assign(slowDirect, {
    capabilities: { ...branch.capabilities, voiceTable: 'platform' as const },
    ready: () => gatePromise,
  })
  const session = new ListenSession({
    fetchChapters: async () => [{ name: '第一章', url: 'u1' }],
    fetchUnits: async () => ['第一段。'],
    narratorOf: async (_, engineId) => (engineId === 'http:slow' ? narratorPromise : undefined),
    engineTierOf: () => 'T0',
    shelfEntryOf: async () => null,
    saveListen: async () => undefined,
    saveProgress: async () => undefined,
    saveCast: async () => castViewOf(),
    synthesize: async () => ({ key: 'k1', playbackRate: 1 }),
    branches: {
      branch: (mode) => (mode === 'direct' ? slowDirect : branch),
      held: () => false,
      pauseAll: () => undefined,
      stopAll: () => undefined,
      releaseAll: () => undefined,
    },
    now: () => 1_700_000_000_000,
    after: () => () => undefined,
    watchPageHide: () => () => undefined,
    debounce,
    defaults: () => ({ engineId: 'http:init', rate: 1, volume: 0.8, prefetchParagraphs: 0 }),
  })

  await session.startListening({
    sourceId: 's1',
    bookKey: 'book-1',
    title: '书',
    chapterIndex: 0,
    paragraphIndex: 0,
    engineId: 'http:init',
  })

  const staleDirect = session.setListenEngine('browser:local')
  await session.setListenEngine('http:next')
  resolveGate(false)
  await expect(staleDirect).resolves.toBeUndefined()
  expect(session.state.get().engineId).toBe('http:next')

  const staleNarrator = session.setListenEngine('http:slow')
  session.stopListening()
  await session.startListening({
    sourceId: 's1',
    bookKey: 'book-1',
    title: '书',
    chapterIndex: 0,
    paragraphIndex: 0,
    engineId: 'http:fresh',
  })
  resolveNarrator('迟到旁白')
  await staleNarrator
  expect(session.state.get().engineId).toBe('http:fresh')
  expect(session.state.get().voice).toBeNull()
})

describe('ListenSession × 章计划归属', () => {
  it('切源等待章计划时改旁白，旧回包后用新旁白继续播放', async () => {
    const h = gatedSession()
    const starting = h.session.startListening({
      sourceId: 's1',
      bookKey: 'book-1',
      title: '书',
      engineId: 'http:a',
    })
    await tick()
    h.gate('http:a', 0).release(planOfChapter(0, 'a', 'a-second'))
    await starting
    h.player.handlers?.onFragmentActive(0, 0)
    expect(h.session.state.get().playing).toBe(true)

    const switching = h.session.setListenEngine('http:b')
    await tick()
    const old = h.gate('http:b', 0, 'b-narrator')
    const saving = h.session.saveNarratorVoice('book-1', 'http:b', 'b-new')
    h.castGate('http:b', 'b-new').release(castViewOf({ narratorVoiceId: 'b-new' }))
    await saving
    old.release(planOfChapter(0, 'b', 'b-second'))
    await tick()
    h.gate('http:b', 0, 'b-new').release(planOfChapter(0, 'b-new', 'new-second'))
    await switching

    const first = h.player.starts.at(-1)?.fragments[0]
    if (first === undefined || !h.player.synthesize) throw new Error('新片单未起播')
    expect(h.player.starts).toHaveLength(2)
    await h.player.synthesize(first, 0, new AbortController().signal)
    expect(h.synthCalls.at(-1)).toMatchObject({ engineId: 'http:b', voice: 'b-new' })
    h.player.handlers?.onFragmentActive(0, 0)
    expect(h.session.state.get()).toMatchObject({ playing: true, loading: false })
  })

  it('切源改旁白后再次切源，最后选中的源接管起播，迟到的计划不打断', async () => {
    const h = gatedSession()
    const starting = h.session.startListening({ sourceId: 's1', bookKey: 'book-1', title: '书', engineId: 'http:a' })
    await tick()
    h.gate('http:a', 0).release(planOfChapter(0, 'a', 'a-second'))
    await starting
    h.player.handlers?.onFragmentActive(0, 0)
    const switching = h.session.setListenEngine('http:b')
    await tick()
    h.session.setListenVoice('b-new')
    h.gate('http:b', 0, 'b-narrator').release(planOfChapter(0, 'b', 'b-second'))
    await tick()
    const last = h.session.setListenEngine('http:c')
    await tick()
    h.gate('http:c', 0).release(planOfChapter(0, 'c', 'c-second'))
    await last
    h.gate('http:b', 0, 'b-new').release(planOfChapter(0, 'b-new', 'new-second'))
    await switching
    expect(h.player.starts.at(-1)?.fragments[1]?.voiceId).toBe('c-second')
    h.player.handlers?.onFragmentActive(0, 0)
    expect(h.session.state.get()).toMatchObject({ engineId: 'http:c', playing: true, loading: false })
  })

  it('换章在途清空旁白：等保存成功再取新章计划，合成不带存档里的旧旁白', async () => {
    const h = gatedSession()
    const starting = h.session.startListening({
      sourceId: 's1',
      bookKey: 'book-1',
      title: '书',
      engineId: 'http:a',
    })
    await tick()
    h.gate('http:a', 0).release(planOfChapter(0, 'a', 'a-second'))
    await starting
    const jumping = h.session.jumpToChapter(1)
    await tick()
    const saving = h.session.saveNarratorVoice('book-1', 'http:a', null)
    h.gate('http:a', 1, 'a-narrator').release(planOfChapter(1, 'old', 'a-second'))
    await tick()
    // 显式音色为空时服务端回退存档：保存结算前不发新计划请求。
    expect(h.gates.find((g) => g.chapterIndex === 1 && g.voice === null)).toBeUndefined()
    h.castGate('http:a', null).release(castViewOf({ narratorVoiceId: null }))
    await saving
    await tick()
    h.gates.find((g) => g.chapterIndex === 1 && g.voice === null)?.release(planOfChapter(1, 'new', 'a-second'))
    await jumping
    const first = h.player.starts.at(-1)?.fragments[0]
    if (first === undefined || !h.player.synthesize) throw new Error('新章未起播')
    expect(h.session.state.get()).toMatchObject({ chapterIndex: 1, voice: null })
    await h.player.synthesize(first, 0, new AbortController().signal)
    expect(h.synthCalls.at(-1)?.voice).toBeUndefined()
  })

  it('换章载入中切源：不请求旧章计划，目标章按新引擎重拉并自动起播', async () => {
    const h = gatedSession()
    const starting = h.session.startListening({
      sourceId: 's1',
      bookKey: 'book-1',
      title: '书',
      chapterIndex: 0,
      paragraphIndex: 0,
      engineId: 'http:a',
      voice: 'a-narrator',
    })
    await tick()
    h.gate('http:a', 0).release(planOfChapter(0, 'a0', 'a-second'))
    await starting

    const jumping = h.session.jumpToChapter(1)
    await tick()
    const switching = h.session.setListenEngine('http:b')
    await tick()
    // 换章载入中切源：不再为上一章（第 0 章）拉新引擎计划。
    expect(
      h.gates.some((row) => row.chapterIndex === 0 && row.engineId === 'http:b'),
      '切源不为旧章拉计划',
    ).toBe(false)
    // 旧引擎对目标章的迟到计划不接管；moveChapter 的计划重试循环按新引擎重问第 1 章。
    h.gate('http:a', 1).release(planOfChapter(1, 'a1', 'a-second'))
    await tick()
    await switching
    await tick()
    h.gate('http:b', 1).release(planOfChapter(1, 'b1', 'b-second'))
    await jumping

    expect(h.session.state.get()).toMatchObject({ chapterIndex: 1, engineId: 'http:b' })
    const fragments = h.player.starts.at(-1)?.fragments ?? []
    const dialogue = fragments[1]
    if (dialogue === undefined || h.player.synthesize === null) throw new Error('分片合成面未接到')
    await h.player.synthesize(dialogue, 1, new AbortController().signal)
    expect(h.synthCalls.at(-1)).toMatchObject({ engineId: 'http:b', voice: 'b-second' })
  })

  it('同参数连续刷新章计划：先发后回也不覆盖后发计划', async () => {
    const h = gatedSession()
    const starting = h.session.startListening({
      sourceId: 's1',
      bookKey: 'book-1',
      title: '书',
      chapterIndex: 0,
      paragraphIndex: 0,
      engineId: 'http:a',
      voice: 'a-narrator',
    })
    await tick()
    h.gate('http:a', 0).release(planOfChapter(0, 'init', 'init-second'))
    await starting

    const first = h.session.refreshPlan()
    const second = h.session.refreshPlan()
    expect(h.gates, '两次刷新各发一问').toHaveLength(3)
    const newer = h.gates[2]
    const older = h.gates[1]
    if (newer === undefined || older === undefined) throw new Error('两次刷新都应发出计划请求')
    newer.release(planOfChapter(0, 'new', 'new-second'))
    await second
    // 第二次已回包，再把第一次的回包放出来（同一章/引擎/旁白，只有先后能区分）。
    older.release(planOfChapter(0, 'stale', 'stale-second'))
    await first

    expect(h.player.starts.at(-1)?.fragments[1]?.voiceId).toBe('new-second')
  })

  it('同章连续两次改旁白：旧旁白的计划不覆盖新旁白', async () => {
    const h = gatedSession()
    const starting = h.session.startListening({
      sourceId: 's1',
      bookKey: 'book-1',
      title: '书',
      chapterIndex: 0,
      paragraphIndex: 0,
      engineId: 'http:a',
      voice: 'v1',
    })
    await tick()
    h.gate('http:a', 0).release(planOfChapter(0, 'v1', 'v1-second'))
    await starting

    h.session.setListenVoice('v2')
    h.session.setListenVoice('v3', { deferPlanRefresh: true })
    const manual = h.session.refreshPlan()
    const gateV2 = h.gates.find((row) => row.voice === 'v2')
    const gateV3 = h.gates.find((row) => row.voice === 'v3')
    if (gateV2 === undefined || gateV3 === undefined) throw new Error('两次旁白刷新都应发出计划请求')
    gateV3.release(planOfChapter(0, 'v3', 'v3-second'))
    await manual
    gateV2.release(planOfChapter(0, 'v2', 'v2-second'))
    await tick()

    expect(h.session.state.get().voice).toBe('v3')
    expect(h.player.starts.at(-1)?.fragments[1]?.voiceId).toBe('v3-second')
  })

  it('换章正文在途时旧刷新计划不接管播放', async () => {
    const h = gatedSession()
    const starting = h.session.startListening({
      sourceId: 's1',
      bookKey: 'book-1',
      title: '书',
      chapterIndex: 0,
      paragraphIndex: 0,
      engineId: 'http:a',
      voice: 'a-narrator',
    })
    await tick()
    h.gate('http:a', 0, 'a-narrator').release(planOfChapter(0, 'init', 'init-second'))
    await starting

    // 改旁白发起一次本章计划刷新，回包暂缓；紧接着换到下一章并挂起正文拉取。
    h.session.setListenVoice('v2')
    const stale = h.gate('http:a', 0, 'v2')
    const releaseFetch = h.holdNextFetch()
    const jumping = h.session.jumpToChapter(1)
    await tick()
    // 旧章的刷新回包先回来：此刻仍在第一章正文载入窗口，不能把旧章片单重新交给播放图。
    stale.release(planOfChapter(0, 'stale', 'stale-second'))
    await tick()
    releaseFetch()
    await tick()
    h.gate('http:a', 1, 'v2').release(planOfChapter(1, 'fresh', 'fresh-second'))
    await jumping

    expect(h.session.state.get()).toMatchObject({ chapterIndex: 1, engineId: 'http:a', voice: 'v2' })
    expect(h.player.starts.at(-1)?.fragments[0]?.id, '新章按自己的计划起播').toBe('ch1:p0:f0')
  })

  it('换章正文在途时导演尾单不补进旧章片单', async () => {
    const h = gatedSession()
    const starting = h.session.startListening({
      sourceId: 's1',
      bookKey: 'book-1',
      title: '书',
      chapterIndex: 0,
      paragraphIndex: 0,
      engineId: 'http:a',
      voice: 'a-narrator',
    })
    await tick()
    h.gates.at(-1)?.release(directorPlan(1, true, 'narrator'))
    await starting
    const handlers = h.player.handlers
    if (handlers === null) throw new Error('分片图未接到回调')
    handlers.onFragmentActive(2, 1)
    await tick()
    const tail = h.gates.at(-1)
    if (tail === undefined) throw new Error('导演复查应发出计划请求')

    const releaseFetch = h.holdNextFetch()
    const jumping = h.session.jumpToChapter(1)
    await tick()
    // 导演复查的更高版本回包先回来：换章决定已经落下，不能把旧章尾单交给播放图。
    tail.release(directorPlan(2, false, 's1'))
    await tick()
    expect(h.player.replaced, '旧章尾单不补进已作废片单').toHaveLength(0)

    releaseFetch()
    await tick()
    h.gate('http:a', 1, 'a-narrator').release(planOfChapter(1, 'fresh', 'fresh-second'))
    await jumping
    expect(h.session.state.get().chapterIndex).toBe(1)
    expect(h.player.replaced).toHaveLength(0)
  })

  it('先发的刷新不覆盖后到的导演尾单', async () => {
    const h = gatedSession()
    const starting = h.session.startListening({
      sourceId: 's1',
      bookKey: 'book-1',
      title: '书',
      chapterIndex: 0,
      paragraphIndex: 0,
      engineId: 'http:a',
      voice: 'a-narrator',
    })
    await tick()
    h.gates.at(-1)?.release(directorPlan(1, true, 'narrator'))
    await starting

    // 手动刷新先发出（版本 1），暂缓回包；随后播放推进触发导演复查（版本 2）。
    const refreshing = h.session.refreshPlan()
    const refreshGate = h.gates.at(-1)
    if (refreshGate === undefined) throw new Error('刷新应发出计划请求')
    const handlers = h.player.handlers
    if (handlers === null) throw new Error('分片图未接到回调')
    handlers.onFragmentActive(2, 1)
    await tick()
    const tail = h.gates.at(-1)
    if (tail === undefined || tail === refreshGate) throw new Error('导演复查应发出计划请求')
    tail.release(directorPlan(2, false, 's1'))
    await tick()
    expect(h.player.replaced, '导演尾单已换进队列').toHaveLength(1)

    // 先发的旧版本刷新随后回包：不得把更新后的片单退回旧版。
    refreshGate.release(planOf())
    await refreshing
    expect(h.player.starts.at(-1)?.fragments, '旧刷新不覆盖更新后的片单').toHaveLength(5)
  })
})

describe('ListenSession × 旁白保存', () => {
  async function playing(
    planQueue: TtsChapterPlan[] = [],
    saveCast?: ListenPlatform['saveCast'],
  ): Promise<ReturnType<typeof setup>> {
    const h = setup(planQueue, saveCast === undefined ? {} : { saveCast })
    await h.session.startListening({
      sourceId: 's1',
      bookKey: 'book-1',
      title: '书',
      chapterIndex: 0,
      paragraphIndex: 0,
      engineId: 'http:plan',
      voice: 'v1',
    })
    return h
  }

  it('同书换起点显式指定音色：不被在途旁白保存挡掉章计划', async () => {
    const gates: CastGate[] = []
    const h = await playing([planOf(), planOfChapter(1, 'v3-plan', 'v3-voice')], gatedSaveCast(gates))
    const saving = h.session.saveNarratorVoice('book-1', 'http:plan', 'v2')
    const starting = h.session.startFromReadingPosition({
      sourceId: 's1',
      bookKey: 'book-1',
      title: '书',
      target: { chapterIndex: 1, paragraphIndex: 0 },
      voice: 'v3',
    })
    await tick()
    gates[0]?.release(castViewOf({ narratorVoiceId: 'v2' }))
    await saving
    await starting
    expect(h.session.state.get()).toMatchObject({ chapterIndex: 1, voice: 'v3' })
    expect(h.player.starts.at(-1)?.fragments[0]?.id).toBe('ch1:p0:f0')
  })

  it('同书换起点期间旁白保存失败：新位置使用回滚后的旁白', async () => {
    const gates: CastGate[] = []
    const h = await playing([], gatedSaveCast(gates))
    const saving = h.session.saveNarratorVoice('book-1', 'http:plan', 'v2')
    const starting = h.session.startFromReadingPosition({
      sourceId: 's1',
      bookKey: 'book-1',
      title: '书',
      target: { chapterIndex: 1, paragraphIndex: 0 },
    })
    await tick()
    gates[0]?.fail(new Error('保存失败'))
    const outcome = await saving
    expect(outcome.saved).toBe(false)
    expect(outcome.rollbackVoice).toBe('v1')
    await starting
    expect(h.session.state.get()).toMatchObject({ chapterIndex: 1, voice: 'v1' })
    const first = h.player.starts.at(-1)?.fragments[0]
    if (first === undefined || !h.player.synthesize) throw new Error('新章未起播')
    await h.player.synthesize(first, 0, new AbortController().signal)
    expect(h.synthCalls.at(-1)?.voice).toBe('v1')
  })

  it('最新失败回到最近确认值；旧失败不推翻新确认', async () => {
    const gates: CastGate[] = []
    const h = await playing([], gatedSaveCast(gates))
    const first = h.session.saveNarratorVoice('book-1', 'http:plan', 'v2')
    gates[0]?.release(castViewOf({ narratorVoiceId: 'v2' }))
    expect((await first).saved).toBe(true)
    expect(h.session.state.get().voice).toBe('v2')

    const latest = h.session.saveNarratorVoice('book-1', 'http:plan', 'v3')
    gates[1]?.fail(new Error('保存失败'))
    const outcome = await latest
    expect(outcome.saved).toBe(false)
    expect(outcome.rollbackVoice).toBe('v2')
    expect(h.session.state.get().voice).toBe('v2')
  })

  it('旧失败被更新保存取代；确认只前进不倒退', async () => {
    const gates: CastGate[] = []
    const h = await playing([], gatedSaveCast(gates))
    const older = h.session.saveNarratorVoice('book-1', 'http:plan', 'v2')
    const newer = h.session.saveNarratorVoice('book-1', 'http:plan', 'v3')
    gates[1]?.release(castViewOf({ narratorVoiceId: 'v3' }))
    expect((await newer).saved).toBe(true)
    gates[0]?.release(castViewOf({ narratorVoiceId: 'v2' }))
    const olderOutcome = await older
    expect(olderOutcome.saved, '旧成功不再改写已确认值').toBe(false)
    expect(h.session.state.get().voice, '迟到旧成功不推翻新确认').toBe('v3')
  })

  it('旧失败不写回；更新失败回到最近确认后迟到的旧成功仍可接任', async () => {
    const gates: CastGate[] = []
    const h = await playing([], gatedSaveCast(gates))
    const older = h.session.saveNarratorVoice('book-1', 'http:plan', 'v2')
    const newer = h.session.saveNarratorVoice('book-1', 'http:plan', 'v3')
    gates[1]?.fail(new Error('保存失败'))
    const failed = await newer
    expect(failed.rollbackVoice).toBe('v1')
    gates[0]?.release(castViewOf({ narratorVoiceId: 'v2' }))
    expect((await older).saved).toBe(true)
    expect(h.session.state.get().voice).toBe('v2')
  })

  it('按架位与朗读源隔离；停止会话后旧保存作废', async () => {
    const gates: CastGate[] = []
    const h = await playing([], gatedSaveCast(gates))
    const mine = h.session.saveNarratorVoice('book-1', 'http:plan', 'v2')
    const otherEngine = h.session.saveNarratorVoice('book-1', 'http:other', 'x')
    const otherBook = h.session.saveNarratorVoice('book-2', 'http:plan', 'y')

    gates[1]?.fail(new Error('别的源失败'))
    gates[2]?.fail(new Error('别的书失败'))
    expect((await otherEngine).rollbackVoice, '非实时源失败交回该键基准供待机回滚').toBeNull()
    expect((await otherBook).rollbackVoice, '非实时书失败交回该键基准供待机回滚').toBeNull()
    expect(h.session.state.get().voice, '别的源 / 别的书失败不改写当前正在播的声音').toBe('v2')
    gates[0]?.fail(new Error('当前失败'))
    expect((await mine).rollbackVoice).toBe('v1')

    const beforeStop = h.session.saveNarratorVoice('book-1', 'http:plan', 'v3')
    h.session.stopListening()
    gates[3]?.fail(new Error('停止后迟到失败'))
    const stopped = await beforeStop
    expect(stopped.saved).toBe(false)
    expect(stopped.rollbackVoice, '停止后旧保存不再有资格改会话').toBeUndefined()
  })
})

describe('ListenSession × 分片跨章续听与连败停机弱网恢复', () => {
  it('分片模式章末自动切入下一章片单并清空上一章降级留痕', async () => {
    const ch0: TtsChapterPlan = {
      ...planOf(),
      planKey: 'pk-0',
      chapterIndex: 0,
      fragments: [fragment({ id: 'ch0:p0:f0', paragraphIndex: 0, text: '首章。' })],
    }
    const ch1: TtsChapterPlan = {
      ...planOf(),
      planKey: 'pk-1',
      chapterIndex: 1,
      fragments: [fragment({ id: 'ch1:p0:f0', paragraphIndex: 0, text: '次章。' })],
    }
    const h = setup([ch0, ch1], {
      fetchUnits: async (_s, _b, chapterIndex) => (chapterIndex === 0 ? ['首章。'] : ['次章。']),
    })
    await h.session.startListening({
      sourceId: 's1',
      bookKey: 'book-1',
      title: '书',
      chapterIndex: 0,
      paragraphIndex: 0,
      engineId: 'http:plan',
      voice: 'narrator',
    })
    h.player.handlers?.onDegraded(0, { reason: 'voice-fallback', fellBackToNarrator: true, usedVoice: 'narrator' })
    h.player.handlers?.onFragmentActive(0, 0)
    expect(h.session.state.get().activeDegradedReason).toBe('voice-fallback')

    h.player.handlers?.onEnded()
    await vi.waitFor(() => {
      expect(h.session.state.get().chapterIndex).toBe(1)
    })
    expect(h.player.starts.at(-1)?.fragments[0]?.id).toBe('ch1:p0:f0')
    h.player.handlers?.onFragmentActive(0, 0)
    expect(h.session.state.get()).toMatchObject({
      chapterIndex: 1,
      paragraphIndex: 0,
      playing: true,
      activeDegradedReason: null,
    })
  })

  it('分片连败停机后手动续听：重置停因与连败计数并从当前片重新排片', async () => {
    const six: TtsChapterPlan = {
      ...planOf(),
      fragments: Array.from({ length: 6 }, (_, i) =>
        fragment({ id: `f${i}`, paragraphIndex: i, fragmentIndex: i, text: `第${i + 1}片。` }),
      ),
    }
    const h = setup([six], {
      fetchUnits: async () => ['第一片。', '第二片。', '第三片。', '第四片。', '第五片。', '第六片。'],
    })
    await h.session.startListening({
      sourceId: 's1',
      bookKey: 'book-1',
      title: '书',
      chapterIndex: 0,
      paragraphIndex: 0,
      engineId: 'http:plan',
      voice: 'narrator',
    })
    for (let i = 0; i < TTS_MAX_CONSECUTIVE_FAILURES; i++) {
      h.player.handlers?.onError(i, new Error('weak network'))
    }
    expect(h.session.state.get()).toMatchObject({
      playing: false,
      halt: { reason: 'consecutive-failures', failures: TTS_MAX_CONSECUTIVE_FAILURES },
    })
    const startsBefore = h.player.starts.length
    const failedAt = TTS_MAX_CONSECUTIVE_FAILURES - 1

    h.session.resumeListening()
    expect(h.session.state.get()).toMatchObject({
      loading: true,
      consecutiveFailures: 0,
      halt: null,
    })
    expect(h.player.starts).toHaveLength(startsBefore + 1)
    // 续播首片再偶发一次失败：不应立刻二次停机，而是跳到下一片继续排片。
    h.player.handlers?.onError(failedAt, new Error('transient'))
    expect(h.session.state.get().halt).toBeNull()
    expect(h.session.state.get().consecutiveFailures).toBe(1)
    h.player.handlers?.onFragmentActive(failedAt + 1, failedAt + 1)
    expect(h.session.state.get()).toMatchObject({
      playing: true,
      paragraphIndex: failedAt + 1,
      consecutiveFailures: 0,
      halt: null,
    })
  })
})
