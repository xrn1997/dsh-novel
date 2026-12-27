import { describe, expect, it, vi } from 'vitest'
import {
  ChapterDirectorPlugin,
  DEFAULT_ORGANIZE_TIMEOUT_MS,
  DEFAULT_TTS_DIRECTOR_ENABLED,
  DEFAULT_TTS_DIRECTOR_MAX_FRAGMENTS,
  DEFAULT_TTS_DIRECTOR_TIMEOUT_MS,
  type DirectorLiveConfig,
} from '@dsh-novel/server/services/tts/director/director-plugin.js'
import type { DirectorLlmClient, DirectorLlmRoute } from '@dsh-novel/server/services/tts/director/llm-bridge.js'
import type { DirectorPromptEntity } from '@dsh-novel/server/services/tts/director/prompt.js'
import { BookGraphStore, storageKeyOf } from '@dsh-novel/server/services/tts/graph/book-graph-store.js'
import { PlanStore } from '@dsh-novel/server/services/tts/plan-store.js'
import { identityOf } from '@dsh-novel/server/services/tts/book-identity.js'
import type { EntityConstraint } from '@dsh-novel/server/services/tts/planner/types.js'
import { PROTAGONIST_I_ENTITY_ID } from '@dsh-novel/shared/wire.js'
import type { TtsChapterPlan, TtsPlanFragment } from '@dsh-novel/shared/wire.js'
import { must } from '../../../../support/fixture.js'

/**
 * 零阻塞导演插件的机器面：默认关闭、缺席宿主 llm 不炸、后台异步补丁、严格 Schema、
 * 超时/非法 JSON 100% 回退规则版、用户约束永久胜过导演、旧 planKey 迟到丢弃、并发去重。
 */

const identity = identityOf('导演之书', '某作者')
const BOOK_KEY = 'https://director.example/book/1'
const STORAGE_KEY = storageKeyOf(identity, BOOK_KEY)

function fragment(patch: Partial<TtsPlanFragment> & { id: string; fragmentIndex: number }): TtsPlanFragment {
  return {
    paragraphIndex: 0,
    charStart: 0,
    charEnd: 4,
    text: '“你来了。”',
    kind: 'dialogue',
    speakerId: 'global:苏晴',
    speakerName: '苏晴',
    emotionTag: 'neutral',
    pauseBeforeMs: 0,
    pauseAfterMs: 120,
    confidence: 0.4,
    isLowConfidence: true,
    ...patch,
  }
}

function planOf(fragments: TtsPlanFragment[]): TtsChapterPlan {
  return {
    planKey: 'plan-director',
    planVersion: 1,
    bookKey: BOOK_KEY,
    identityKey: identity.key,
    storageKey: STORAGE_KEY,
    chapterIndex: 2,
    effectiveTier: 'T2',
    mode: 'expressive',
    profileFingerprint: 'fp',
    fragments,
    castSummary: [
      { speakerId: 'global:林三', speakerName: '林三', mentionCount: 4, dialogueCount: 2, voiceId: 'v-lin' },
      { speakerId: 'global:苏晴', speakerName: '苏晴', mentionCount: 3, dialogueCount: 1, voiceId: 'v-su' },
    ],
    generatedAt: 1,
  }
}

function basePlan(): TtsChapterPlan {
  return planOf([
    fragment({ id: 'ch2:p0:f0', fragmentIndex: 0 }),
    fragment({
      id: 'ch2:p1:f0',
      fragmentIndex: 1,
      paragraphIndex: 1,
      kind: 'narration',
      text: '他抬起头。',
      speakerId: '__narrator__',
      speakerName: 'narrator',
      confidence: 1,
      isLowConfidence: false,
    }),
    fragment({
      id: 'ch2:p2:f0',
      fragmentIndex: 2,
      paragraphIndex: 2,
      text: '“嗯。”',
      speakerId: 'global:林三',
      speakerName: '林三',
      confidence: 0.9,
      isLowConfidence: false,
    }),
  ])
}

const entities: readonly DirectorPromptEntity[] = [
  { speakerId: 'global:林三', displayName: '林三', aliases: ['三哥'], gender: 'male' },
  { speakerId: 'global:苏晴', displayName: '苏晴', aliases: [], gender: 'female' },
]

const live: DirectorLiveConfig = {
  enabled: true,
  route: { provider: 'test-provider', model: 'test-model' },
  timeoutMs: DEFAULT_TTS_DIRECTOR_TIMEOUT_MS,
  maxFragments: DEFAULT_TTS_DIRECTOR_MAX_FRAGMENTS,
}

function setup(
  options: {
    llm?: (route: DirectorLlmRoute) => DirectorLlmClient | undefined
    after?: (ms: number, cb: () => void) => () => void
    warn?: (...args: unknown[]) => void
  } = {},
) {
  const planStore = new PlanStore()
  const graphStore = new BookGraphStore(null)
  const warnings: unknown[][] = []
  const plugin = new ChapterDirectorPlugin({
    planStore,
    graphStore,
    ...(options.llm === undefined ? {} : { llm: options.llm }),
    ...(options.after === undefined ? {} : { after: options.after }),
    now: () => 1000,
    warn:
      options.warn ??
      ((...args: unknown[]) => {
        warnings.push(args)
      }),
  })
  return { planStore, graphStore, plugin, warnings }
}

function answerOf(...patches: unknown[]): string {
  return JSON.stringify({ fragmentPatches: patches })
}

function userConstraint(patch: Partial<EntityConstraint> = {}): EntityConstraint {
  return {
    id: 'user-1',
    kind: 'speaker-override',
    a: 'global:苏晴',
    value: 'global:苏晴',
    fragmentId: 'ch2:p0:f0',
    chapterIndex: 2,
    source: 'user',
    weight: Number.POSITIVE_INFINITY,
    createdAt: 1,
    ...patch,
  }
}

function controlledClient(): {
  client: DirectorLlmClient
  calls: { prompt: string; signal: AbortSignal }[]
  resolve: (value: string) => void
  reject: (error: unknown) => void
} {
  const calls: { prompt: string; signal: AbortSignal }[] = []
  let resolveFn: ((value: string) => void) | null = null
  let rejectFn: ((error: unknown) => void) | null = null
  const client: DirectorLlmClient = {
    complete(prompt, opts) {
      calls.push({ prompt, signal: opts.signal })
      return new Promise<string>((resolve, reject) => {
        resolveFn = resolve
        rejectFn = reject
      })
    },
  }
  return {
    client,
    calls,
    resolve: (value: string) => {
      resolveFn?.(value)
    },
    reject: (error: unknown) => {
      rejectFn?.(error)
    },
  }
}

describe('默认关闭 / 宿主缺席 / 无候选：零请求', () => {
  it('缺省常量就是关闭：ADR-0132 的隐私姿态不靠调用方自觉', () => {
    expect(DEFAULT_TTS_DIRECTOR_ENABLED).toBe(false)
  })

  it('enabled=false 直接返回 false，连 prompt 都不组', () => {
    // 观测面必须是真挂上的 llm 客户端：拿一个没人写过的数组断言，等于没测「连 prompt 都不组」。
    const controlled = controlledClient()
    const { planStore, plugin } = setup({ llm: () => controlled.client })
    planStore.set(basePlan())
    expect(plugin.schedule(basePlan(), { ...live, enabled: false }, { entities, constraints: [] })).toBe(false)
    expect(controlled.calls).toHaveLength(0)
  })

  it('宿主没有 llm 服务：返回 false，不抛、不排任务', () => {
    const { planStore, plugin } = setup({ llm: () => undefined })
    planStore.set(basePlan())
    expect(plugin.schedule(basePlan(), live, { entities, constraints: [] })).toBe(false)
  })

  it('enabled=true 但没选模型：返回 false，不碰 llm，且只 warn 一次', () => {
    const llm = controlledClient()
    const { planStore, plugin, warnings } = setup({ llm: () => llm.client })
    planStore.set(basePlan())
    const missing: DirectorLiveConfig = { ...live, route: null }
    expect(plugin.schedule(basePlan(), missing, { entities, constraints: [] })).toBe(false)
    expect(plugin.schedule(basePlan(), missing, { entities, constraints: [] })).toBe(false)
    expect(llm.calls, '没选模型就不该发起模型调用').toHaveLength(0)
    expect(warnings, '同一配置状态只提醒一次').toHaveLength(1)
  })

  it('用户选定的 provider / model 原样交给 llm getter，不在插件里再解析', () => {
    const seen: DirectorLlmRoute[] = []
    const llm = controlledClient()
    const { planStore, plugin } = setup({
      llm: (route) => {
        seen.push(route)
        return llm.client
      },
    })
    planStore.set(basePlan())
    plugin.schedule(basePlan(), live, { entities, constraints: [] })
    expect(seen).toEqual([{ provider: live.route?.provider, model: live.route?.model }])
  })

  it('没有低置信度候选：返回 false 且连 prompt 都不组；maxFragments=0 同样不送', () => {
    const plan = planOf([
      fragment({
        id: 'ch2:p0:f0',
        fragmentIndex: 0,
        confidence: 0.95,
        isLowConfidence: false,
      }),
    ])
    const llm = controlledClient()
    const { planStore, plugin } = setup({ llm: () => llm.client })
    planStore.set(plan)
    expect(plugin.schedule(plan, live, { entities, constraints: [] })).toBe(false)
    planStore.set(basePlan())
    expect(plugin.schedule(basePlan(), { ...live, maxFragments: 0 }, { entities, constraints: [] })).toBe(false)
    expect(llm.calls, '候选闸先于任何模型调用').toHaveLength(0)
  })
})

describe('零阻塞 + 成功补丁', () => {
  it('schedule 同步返回 true，模型未回执时计划仍是 v1；回执后 v2 + 字段修补', async () => {
    const plan = basePlan()
    const llm = controlledClient()
    const { planStore, graphStore, plugin } = setup({ llm: () => llm.client })
    planStore.set(plan)

    const pending = plugin.schedule(plan, live, { entities, constraints: [] })
    expect(pending, '规则计划算完就该交给后台，不 await 模型').toBe(true)
    expect(planStore.get(plan.planKey)?.planVersion).toBe(1)
    expect(llm.calls).toHaveLength(1)

    llm.resolve(
      answerOf({
        fragmentId: 'ch2:p0:f0',
        speakerId: 'global:林三',
        speakerName: '林三',
        emotionTag: 'angry',
        confidence: 0.93,
      }),
    )
    await plugin.settle()

    const patched = must(planStore.get(plan.planKey), '计划仍在')
    expect(patched.planVersion).toBe(2)
    expect(patched.directorPending).toBe(false)
    const first = must(patched.fragments[0], '首片')
    expect(first).toMatchObject({
      id: 'ch2:p0:f0',
      speakerId: 'global:林三',
      speakerName: '林三',
      emotionTag: 'angry',
      text: '“你来了。”',
      paragraphIndex: 0,
      charStart: 0,
      charEnd: 4,
      pauseBeforeMs: 0,
      pauseAfterMs: 120,
    })
    expect(first.confidence).toBeGreaterThanOrEqual(0.8)
    expect(first.isLowConfidence).toBeUndefined()
    expect(patched.fragments.map((item) => item.id)).toEqual(plan.fragments.map((item) => item.id))

    const record = await graphStore.loadOrCreate(identity, BOOK_KEY)
    const speaker = must(
      record.constraints.find((item) => item.kind === 'speaker-override'),
      '导演说话人约束',
    )
    expect(speaker).toMatchObject({ source: 'director', weight: 10, fragmentId: 'ch2:p0:f0' })
    expect(record.graphRevision, '导演写约束不递增 revision').toBe(0)
  })

  it('导演只给裸说话人名时：落盘约束写解析后的命名空间键，章内角色不被折成 global', async () => {
    const chapterEntity: DirectorPromptEntity = {
      speakerId: 'ch2:黑衣人',
      displayName: '黑衣人',
      aliases: [],
      gender: 'unknown',
    }
    const plan = planOf([
      fragment({ id: 'ch2:p0:f0', fragmentIndex: 0, speakerId: 'ch2:黑衣人', speakerName: '黑衣人' }),
    ])
    const llm = controlledClient()
    const { planStore, graphStore, plugin } = setup({ llm: () => llm.client })
    planStore.set(plan)

    expect(plugin.schedule(plan, live, { entities: [chapterEntity], constraints: [] })).toBe(true)
    llm.resolve(answerOf({ fragmentId: 'ch2:p0:f0', speakerName: '黑衣人', confidence: 0.95 }))
    await plugin.settle()

    const record = await graphStore.loadOrCreate(identity, BOOK_KEY)
    const speaker = must(
      record.constraints.find((item) => item.kind === 'speaker-override'),
      '导演说话人约束',
    )
    expect(speaker, '落盘的是规范实体键，不是模型原始裸名').toMatchObject({
      a: 'ch2:黑衣人',
      value: 'ch2:黑衣人',
    })
  })

  it('改派说话人同时换成目标角色的音色（不沿用原说话人的占位指派）', async () => {
    const plan = basePlan()
    const llm = controlledClient()
    const { planStore, plugin } = setup({ llm: () => llm.client })
    planStore.set(plan)
    plugin.schedule(plan, live, { entities, constraints: [] })
    llm.resolve(
      answerOf({
        fragmentId: 'ch2:p0:f0',
        speakerId: 'global:林三',
        speakerName: '林三',
        confidence: 0.95,
      }),
    )
    await plugin.settle()
    const patched = must(planStore.get(plan.planKey), '计划')
    expect(patched.fragments[0]).toMatchObject({ speakerId: 'global:林三', voiceId: 'v-lin' })
  })

  it('别名建议落 director/10；用户 not-same 时整条静默丢弃', async () => {
    const plan = basePlan()
    const llm = controlledClient()
    const { planStore, graphStore, plugin } = setup({ llm: () => llm.client })
    planStore.set(plan)
    const notSame = userConstraint({
      id: 'not-same-1',
      kind: 'not-same',
      a: 'global:林三',
      b: 'global:三哥',
    })
    await graphStore.appendConstraint(STORAGE_KEY, notSame)

    plugin.schedule(plan, live, { entities, constraints: [notSame] })
    llm.resolve(JSON.stringify({ aliasSuggestions: [{ a: 'global:林三', b: 'global:三哥' }] }))
    await plugin.settle()

    const record = await graphStore.loadOrCreate(identity, BOOK_KEY)
    expect(record.constraints.map((item) => item.id)).toEqual(['not-same-1'])
    expect(planStore.get(plan.planKey)?.planVersion, '没有可落地的补丁就不抬版本').toBe(1)
  })
})

describe('用户约束永久胜过导演', () => {
  it('同一片已有 user speaker-override：导演不改说话人，图谱里 user 权重原样', async () => {
    const plan = basePlan()
    const llm = controlledClient()
    const { planStore, graphStore, plugin } = setup({ llm: () => llm.client })
    planStore.set(plan)
    const user = userConstraint()
    await graphStore.appendConstraint(STORAGE_KEY, user)

    plugin.schedule(plan, live, { entities, constraints: [user] })
    llm.resolve(
      answerOf({
        fragmentId: 'ch2:p0:f0',
        speakerId: 'global:林三',
        speakerName: '林三',
        emotionTag: 'sad',
        confidence: 0.95,
      }),
    )
    await plugin.settle()

    const patched = must(planStore.get(plan.planKey), '计划')
    expect(patched.fragments[0]?.speakerId, '用户锁住的说话人不变').toBe('global:苏晴')
    expect(patched.fragments[0]?.emotionTag, '情绪不是用户锁，可以补').toBe('sad')
    const record = await graphStore.loadOrCreate(identity, BOOK_KEY)
    const kept = must(
      record.constraints.find((item) => item.id === user.id),
      '用户约束',
    )
    expect(kept.weight).toBe(Number.POSITIVE_INFINITY)
    expect(kept.source).toBe('user')
  })
})

describe('100% 回退规则版：异常 / 超时 / 非法 JSON / 幻觉', () => {
  it('非法 JSON：warn 一次、计划版本与分片不动、pending 落回 false', async () => {
    const plan = basePlan()
    const llm = controlledClient()
    const { planStore, plugin, warnings } = setup({ llm: () => llm.client })
    planStore.set(plan)
    plugin.schedule(plan, live, { entities, constraints: [] })
    llm.resolve('这不是 JSON')
    await plugin.settle()
    const after = must(planStore.get(plan.planKey), '计划')
    expect(after.planVersion).toBe(1)
    expect(after.fragments).toEqual(plan.fragments)
    expect(after.directorPending).toBe(false)
    expect(warnings.length).toBeGreaterThan(0)
  })

  it('模型抛错：只 warn，计划原样，绝不变成 unhandled rejection', async () => {
    const plan = basePlan()
    const llm = controlledClient()
    const { planStore, plugin } = setup({ llm: () => llm.client })
    planStore.set(plan)
    plugin.schedule(plan, live, { entities, constraints: [] })
    llm.reject(new Error('upstream down'))
    await plugin.settle()
    expect(planStore.get(plan.planKey)).toEqual({ ...plan, directorPending: false })
  })

  it('超时：AbortController 在阈值处立刻 abort，补丁一条不落', async () => {
    const plan = basePlan()
    const timer: { fire: (() => void) | null } = { fire: null }
    const seen: { signal: AbortSignal | null } = { signal: null }
    const llm: DirectorLlmClient = {
      complete: (_prompt, opts) => {
        seen.signal = opts.signal
        return new Promise<string>((_resolve, reject) => {
          opts.signal.addEventListener(
            'abort',
            () => {
              reject(new Error('aborted'))
            },
            { once: true },
          )
        })
      },
    }
    const { planStore, plugin } = setup({
      llm: () => llm,
      after: (_ms, cb) => {
        timer.fire = cb
        return () => undefined
      },
    })
    planStore.set(plan)
    expect(plugin.schedule(plan, { ...live, timeoutMs: 25 }, { entities, constraints: [] })).toBe(true)
    timer.fire?.()
    await plugin.settle()
    const signal = seen.signal
    if (signal === null) throw new Error('请求未带 signal')
    expect(signal.aborted).toBe(true)
    const after = must(planStore.get(plan.planKey), '计划')
    expect(after.planVersion).toBe(1)
    expect(after.fragments).toEqual(plan.fragments)
    expect(after.directorPending).toBe(false)
  })

  it('幻觉 fragmentId / 枚举外情绪：单条丢弃，计划不动', async () => {
    const plan = basePlan()
    const llm = controlledClient()
    const { planStore, graphStore, plugin } = setup({ llm: () => llm.client })
    planStore.set(plan)
    plugin.schedule(plan, live, { entities, constraints: [] })
    llm.resolve(
      answerOf(
        { fragmentId: 'ch9:p9:f9', speakerName: '霍去病', confidence: 0.99 },
        { fragmentId: 'ch2:p0:f0', emotionTag: 'smug', confidence: 0.95 },
      ),
    )
    await plugin.settle()
    const after = must(planStore.get(plan.planKey), '计划')
    expect(after.planVersion).toBe(1)
    expect(after.fragments).toEqual(plan.fragments)
    expect((await graphStore.loadOrCreate(identity, BOOK_KEY)).constraints).toEqual([])
  })
})

describe('并发去重与旧 planKey 迟到丢弃', () => {
  it('同 planKey 在途时再 schedule：返回 true 但不发第二发请求', async () => {
    const plan = basePlan()
    const llm = controlledClient()
    const { planStore, plugin } = setup({ llm: () => llm.client })
    planStore.set(plan)
    expect(plugin.schedule(plan, live, { entities, constraints: [] })).toBe(true)
    expect(plugin.schedule(plan, live, { entities, constraints: [] })).toBe(true)
    expect(llm.calls).toHaveLength(1)
    llm.resolve('{"fragmentPatches":[]}')
    await plugin.settle()
  })

  it('期间用户纠错把整本计划失效：晚到回执静默丢弃，不写图、不复活计划', async () => {
    const plan = basePlan()
    const llm = controlledClient()
    const { planStore, graphStore, plugin } = setup({ llm: () => llm.client })
    planStore.set(plan)
    plugin.schedule(plan, live, { entities, constraints: [] })
    planStore.invalidateBook(STORAGE_KEY)
    llm.resolve(answerOf({ fragmentId: 'ch2:p0:f0', speakerName: '林三', confidence: 0.95 }))
    await plugin.settle()
    expect(planStore.get(plan.planKey)).toBeNull()
    expect((await graphStore.loadOrCreate(identity, BOOK_KEY)).constraints).toEqual([])
  })

  it.each([1, 2])('计划已重建为版本 %i（同键重加或升级），不拿旧回执覆盖它', async (planVersion) => {
    const plan = basePlan()
    const llm = controlledClient()
    const { planStore, plugin } = setup({ llm: () => llm.client })
    planStore.set(plan)
    plugin.schedule(plan, live, { entities, constraints: [] })
    const newer = { ...plan, planVersion, fragments: plan.fragments.map((item) => ({ ...item })) }
    planStore.set(newer)
    llm.resolve(answerOf({ fragmentId: 'ch2:p0:f0', speakerName: '林三', confidence: 0.95 }))
    await plugin.settle()
    const after = must(planStore.get(plan.planKey), '计划')
    expect(after.planVersion).toBe(planVersion)
    expect(after.fragments).toEqual(newer.fragments)
  })

  it('约束写入期间计划作废：已写导演约束回滚，不留长期噪音', async () => {
    const plan = basePlan()
    const llm = controlledClient()
    const { planStore, graphStore, plugin } = setup({ llm: () => llm.client })
    planStore.set(plan)
    const original = graphStore.applyDirectorBatch.bind(graphStore)
    vi.spyOn(graphStore, 'applyDirectorBatch').mockImplementation(async (storageKey, batch, opts) => {
      const result = await original(storageKey, batch, opts)
      // 写图窗口里用户纠错 / 换参：计划版本已变，约束不该留下来
      planStore.patch(plan.planKey, (live) => ({ ...live, planVersion: 2 }))
      return result
    })
    plugin.schedule(plan, live, { entities, constraints: [] })
    llm.resolve(
      answerOf({
        fragmentId: 'ch2:p0:f0',
        speakerId: 'global:林三',
        speakerName: '林三',
        confidence: 0.95,
      }),
    )
    await plugin.settle()
    const graph = await graphStore.loadOrCreate(identity, BOOK_KEY)
    expect(graph.constraints.filter((constraint) => constraint.source === 'director')).toEqual([])
    expect(planStore.get(plan.planKey)?.planVersion).toBe(2)
  })

  it('dispose 清掉在途计划的 directorPending：「复核中」不跨生命周期挂着', async () => {
    const plan = basePlan()
    const llm = controlledClient()
    const { planStore, plugin } = setup({ llm: () => llm.client })
    planStore.set({ ...plan, directorPending: true })
    plugin.schedule({ ...plan, directorPending: true }, live, { entities, constraints: [] })
    plugin.dispose()
    expect(planStore.get(plan.planKey)?.directorPending).toBe(false)
    llm.resolve('{}')
    await plugin.settle()
  })

  it('插件卸载后迟到回执只丢弃：不写图、不改计划', async () => {
    const plan = basePlan()
    const llm = controlledClient()
    const { planStore, graphStore, plugin } = setup({ llm: () => llm.client })
    planStore.set(plan)
    plugin.schedule(plan, live, { entities, constraints: [] })
    plugin.dispose()
    llm.resolve(
      answerOf({
        fragmentId: 'ch2:p0:f0',
        speakerId: 'global:林三',
        speakerName: '林三',
        confidence: 0.95,
      }),
    )
    await plugin.settle()
    expect(planStore.get(plan.planKey), '计划原样').toEqual(plan)
    expect((await graphStore.loadOrCreate(identity, BOOK_KEY)).constraints).toEqual([])
  })

  it('dispose 会 abort 在途 LLM 请求，并按 cast / fragments / 主角占位 回退解析 speakerId', async () => {
    let aborted = false
    const llm: DirectorLlmClient = {
      complete: (_prompt, opts) =>
        new Promise<string>((_resolve, reject) => {
          opts.signal.addEventListener(
            'abort',
            () => {
              aborted = true
              reject(new Error('aborted'))
            },
            { once: true },
          )
        }),
    }
    const base = basePlan()
    const plan = {
      ...base,
      fragments: [
        ...base.fragments,
        {
          id: 'ch2:p3:f0',
          paragraphIndex: 3,
          fragmentIndex: 3,
          charStart: 0,
          charEnd: 4,
          text: '“是我。”',
          kind: 'inner-monologue' as const,
          speakerId: PROTAGONIST_I_ENTITY_ID,
          speakerName: '我',
          emotionTag: 'neutral' as const,
          pauseBeforeMs: 0,
          pauseAfterMs: 0,
          confidence: 0.4,
        },
      ],
      castSummary: [
        ...base.castSummary,
        {
          speakerId: 'global:未知主角',
          speakerName: '未知主角',
          voiceId: 'v-hero',
          mentionCount: 3,
          dialogueCount: 2,
        },
      ],
    }

    const first = setup({ llm: () => llm })
    first.planStore.set(plan)
    first.plugin.schedule(plan, live, { entities, constraints: [] })
    first.plugin.dispose()
    await first.plugin.settle()
    expect(aborted).toBe(true)

    const ctrl = controlledClient()
    const second = setup({ llm: () => ctrl.client })
    second.planStore.set(plan)
    second.plugin.schedule(plan, live, { entities, constraints: [] })
    ctrl.resolve(
      answerOf(
        { fragmentId: 'ch2:p0:f0', speakerId: 'global:未知主角', speakerName: '其他名', confidence: 0.9 },
        { fragmentId: 'ch2:p3:f0', speakerId: PROTAGONIST_I_ENTITY_ID, speakerName: '主角本人', confidence: 0.9 },
      ),
    )
    await second.plugin.settle()
    const patched = must(second.planStore.get(plan.planKey), '计划')
    expect(patched.fragments[0]?.voiceId).toBe('v-hero')
    expect(patched.fragments[3]?.speakerId).toBe(PROTAGONIST_I_ENTITY_ID)
  })
})

describe('Phase 2 导演扩展：newEntities / excludeEntities / 旁白回收 / organize', () => {
  it('支持 newEntities 入图赋声、excludeEntities 软剔除、旁白改派与跳过用户锁定角色', async () => {
    const ghostEntity: DirectorPromptEntity = {
      speakerId: 'global:龙圣城',
      displayName: '龙圣城',
      aliases: [],
      gender: 'unknown',
    }
    const plan = planOf([
      fragment({ id: 'ch2:p0:f0', fragmentIndex: 0, speakerId: 'global:苏晴', speakerName: '苏晴', voiceId: 'v-su' }),
      fragment({
        id: 'ch2:p1:f0',
        fragmentIndex: 1,
        paragraphIndex: 1,
        speakerId: 'global:龙圣城',
        speakerName: '龙圣城',
        voiceId: 'v-ghost',
        isLowConfidence: false,
        confidence: 0.9,
      }),
      fragment({
        id: 'ch2:p2:f0',
        fragmentIndex: 2,
        paragraphIndex: 2,
        speakerId: 'global:林三',
        speakerName: '林三',
        voiceId: 'v-lin',
        text: '“哈哈！”',
      }),
    ])
    const llm = controlledClient()
    const { planStore, graphStore, plugin } = setup({ llm: () => llm.client })
    planStore.set(plan)

    expect(
      plugin.schedule(plan, live, {
        entities: [...entities, ghostEntity],
        constraints: [],
        protectedEntityIds: new Set(['global:苏晴']),
      }),
    ).toBe(true)

    llm.resolve(
      JSON.stringify({
        newEntities: [{ name: '药老', gender: 'male', ageHint: 'elder' }],
        excludeEntities: ['global:龙圣城', 'global:苏晴'],
        fragmentPatches: [
          { fragmentId: 'ch2:p0:f0', speakerId: 'global:药老', speakerName: '药老', confidence: 0.94 },
          { fragmentId: 'ch2:p2:f0', speakerId: '__narrator__', confidence: 0.9 },
        ],
      }),
    )
    await plugin.settle()

    const patched = must(planStore.get(plan.planKey), '计划')
    expect(patched.fragments[0]?.speakerId).toBe('global:药老')
    expect(patched.fragments[1]?.speakerId, '被导演剔除的实体当章退回旁白').toBe('__narrator__')
    expect(patched.fragments[1]?.voiceId).toBeUndefined()
    expect(patched.fragments[2]?.speakerId).toBe('__narrator__')

    const record = await graphStore.loadOrCreate(identity, BOOK_KEY)
    expect(record.entities['global:药老']).toMatchObject({ displayName: '药老', genderScore: -1, ageHint: 'elder' })
    expect(
      record.constraints.some((c) => c.kind === 'exclude-entity' && c.a === 'global:龙圣城' && c.source === 'director'),
    ).toBe(true)
    expect(
      record.constraints.some((c) => c.kind === 'exclude-entity' && c.a === 'global:苏晴'),
      '用户锁音色角色不得写入导演 exclude',
    ).toBe(false)
  })

  it('organize：缺模型报 InvalidRequest，缺宿主 llm 报 DirectorUnavailable，成功写入图谱并递增 revision', async () => {
    const plan = basePlan()
    const noRoute = setup({ llm: () => controlledClient().client })
    await expect(
      noRoute.plugin.organize({
        plan,
        config: { ...live, route: null },
        catalog: { entities, constraints: [] },
      }),
    ).rejects.toThrow(/服务商与模型/)

    const noLlm = setup({ llm: () => undefined })
    await expect(
      noLlm.plugin.organize({
        plan,
        config: live,
        catalog: { entities, constraints: [] },
      }),
    ).rejects.toThrow(/宿主未提供模型服务/)

    const llm = controlledClient()
    const ok = setup({ llm: () => llm.client })
    const batchSpy = vi.spyOn(ok.graphStore, 'applyDirectorBatch')
    const promise = ok.plugin.organize({
      plan,
      config: live,
      catalog: {
        entities: [...entities, { speakerId: 'global:广场', displayName: '广场', aliases: [], gender: 'unknown' }],
        constraints: [],
      },
    })
    llm.resolve(
      JSON.stringify({
        newEntities: [{ name: '药老', gender: 'male' }],
        excludeEntities: ['global:广场'],
        aliasSuggestions: [{ a: '林三', b: '三哥' }],
        genderUpdates: [{ entityId: 'global:林三', gender: 'male' }],
        fragmentPatches: [{ fragmentId: 'ch2:p0:f0', speakerId: 'global:林三', confidence: 0.92 }],
      }),
    )
    const summary = await promise
    expect(summary).toEqual({
      addedEntities: 1,
      mergedAliases: 1,
      excludedEntities: 1,
      updatedGenders: 1,
      patchedFragments: 1,
    })
    expect(batchSpy, '一次 AI 整理只允许落一次合并写口').toHaveBeenCalledTimes(1)
    const record = await ok.graphStore.loadOrCreate(identity, BOOK_KEY)
    expect(record.graphRevision).toBe(1)
    expect(record.entities['global:药老']).toBeDefined()
    expect(record.constraints.some((c) => c.kind === 'exclude-entity' && c.a === 'global:广场')).toBe(true)
    expect(record.constraints.some((c) => c.kind === 'gender' && c.a === 'global:林三' && c.value === 'male')).toBe(
      true,
    )
  })

  it('organize：最短等待预算为 90 秒且用户性别纠错不被导演性别更新覆写', async () => {
    expect(DEFAULT_ORGANIZE_TIMEOUT_MS).toBe(90_000)
    const plan = basePlan()
    const llm = controlledClient()
    const seenTimeouts: number[] = []
    const ok = setup({
      llm: () => llm.client,
      after: (ms, cb) => {
        seenTimeouts.push(ms)
        return () => {
          void cb
        }
      },
    })
    const summaryPromise = ok.plugin.organize({
      plan,
      config: { ...live, timeoutMs: 2000 },
      catalog: {
        entities,
        constraints: [
          userConstraint({ id: 'user:gender:global:林三', kind: 'gender', a: 'global:林三', value: 'female' }),
        ],
      },
    })
    expect(seenTimeouts).toEqual([90_000])
    llm.resolve(
      JSON.stringify({
        genderUpdates: [
          { entityId: 'global:林三', gender: 'male' },
          { entityId: 'global:苏晴', gender: 'female' },
        ],
      }),
    )
    const summary = await summaryPromise
    expect(summary.updatedGenders).toBe(1)
    const record = await ok.graphStore.loadOrCreate(identity, BOOK_KEY)
    expect(
      record.constraints.some((c) => c.kind === 'gender' && c.a === 'global:林三' && c.source === 'director'),
    ).toBe(false)
    expect(record.constraints.some((c) => c.kind === 'gender' && c.a === 'global:苏晴' && c.value === 'female')).toBe(
      true,
    )
  })

  it('organize：章内同名用户性别约束不阻断全局实体的导演修正', async () => {
    const plan = basePlan()
    const llm = controlledClient()
    const ok = setup({ llm: () => llm.client })
    const promise = ok.plugin.organize({
      plan,
      config: live,
      catalog: {
        entities,
        constraints: [
          userConstraint({
            id: 'user:gender:ch3:林三',
            kind: 'gender',
            a: 'ch3:林三',
            value: 'female',
          }),
        ],
      },
    })
    llm.resolve(
      JSON.stringify({
        genderUpdates: [{ entityId: 'global:林三', gender: 'male' }],
      }),
    )
    const summary = await promise
    expect(summary.updatedGenders).toBe(1)
    const record = await ok.graphStore.loadOrCreate(identity, BOOK_KEY)
    expect(
      record.constraints.some((c) => c.kind === 'gender' && c.a === 'global:林三' && c.source === 'director'),
    ).toBe(true)
  })

  it('organize：用户在同一 alias 分量另一键上的性别锁同样挡住导演覆写', async () => {
    const plan = basePlan()
    const llm = controlledClient()
    const ok = setup({ llm: () => llm.client })
    const promise = ok.plugin.organize({
      plan,
      config: live,
      catalog: {
        entities,
        constraints: [
          userConstraint({ id: 'user:alias:林三哥', kind: 'alias', a: 'global:林三哥', b: 'global:林三' }),
          userConstraint({
            id: 'user:gender:global:林三哥',
            kind: 'gender',
            a: 'global:林三哥',
            value: 'female',
          }),
        ],
      },
    })
    llm.resolve(
      JSON.stringify({
        genderUpdates: [{ entityId: 'global:林三', gender: 'male' }],
      }),
    )
    const summary = await promise
    expect(summary.updatedGenders).toBe(0)
    const record = await ok.graphStore.loadOrCreate(identity, BOOK_KEY)
    expect(
      record.constraints.some((c) => c.kind === 'gender' && c.a === 'global:林三' && c.source === 'director'),
    ).toBe(false)
  })

  it('organize：用户锁在称谓变体键上，同样挡住宿称谓基名的导演修正', async () => {
    const plan = basePlan()
    const llm = controlledClient()
    const ok = setup({ llm: () => llm.client })
    const promise = ok.plugin.organize({
      plan,
      config: live,
      catalog: {
        entities: [
          ...entities,
          { speakerId: 'global:林三师兄', displayName: '林三师兄', aliases: [], gender: 'unknown' },
        ],
        constraints: [
          userConstraint({
            id: 'user:gender:global:林三师兄',
            kind: 'gender',
            a: 'global:林三师兄',
            value: 'female',
          }),
        ],
      },
    })
    llm.resolve(
      JSON.stringify({
        genderUpdates: [{ entityId: 'global:林三', gender: 'male' }],
      }),
    )
    const summary = await promise
    expect(summary.updatedGenders).toBe(0)
    const record = await ok.graphStore.loadOrCreate(identity, BOOK_KEY)
    expect(
      record.constraints.some((c) => c.kind === 'gender' && c.a === 'global:林三' && c.source === 'director'),
    ).toBe(false)
  })

  it('organize：模型往返期间新增的用户性别锁在写盘前生效', async () => {
    const plan = basePlan()
    const llm = controlledClient()
    const ok = setup({ llm: () => llm.client })
    const promise = ok.plugin.organize({
      plan,
      config: live,
      catalog: { entities, constraints: [] },
    })
    // 请求已起飞（catalog 快照里没有这把锁），用户此刻点了性别切换。
    await ok.graphStore.appendConstraint(
      STORAGE_KEY,
      userConstraint({
        id: 'user:gender:global:林三',
        kind: 'gender',
        a: 'global:林三',
        value: 'female',
      }),
    )
    llm.resolve(
      JSON.stringify({
        genderUpdates: [{ entityId: 'global:林三', gender: 'male' }],
      }),
    )
    const summary = await promise
    expect(summary.updatedGenders).toBe(0)
    const record = await ok.graphStore.loadOrCreate(identity, BOOK_KEY)
    expect(
      record.constraints.some((c) => c.kind === 'gender' && c.a === 'global:林三' && c.source === 'director'),
    ).toBe(false)
  })

  it('organize：模型往返期间新增的用户剔除同样进入写盘闸，导演不再改该角色', async () => {
    const plan = basePlan()
    const llm = controlledClient()
    const ok = setup({ llm: () => llm.client })
    const promise = ok.plugin.organize({
      plan,
      config: live,
      catalog: { entities, constraints: [] },
    })
    await ok.graphStore.appendConstraint(
      STORAGE_KEY,
      userConstraint({
        id: 'user:exclude:global:林三',
        kind: 'exclude-entity',
        a: 'global:林三',
      }),
    )
    llm.resolve(
      JSON.stringify({
        genderUpdates: [{ entityId: 'global:林三', gender: 'male' }],
      }),
    )
    const summary = await promise
    expect(summary.updatedGenders).toBe(0)
    const record = await ok.graphStore.loadOrCreate(identity, BOOK_KEY)
    expect(record.constraints.some((c) => c.kind === 'gender' && c.a === 'global:林三')).toBe(false)
  })

  it('organize：同一实体重跑只覆盖同一条导演性别约束，不刷成流水', async () => {
    const llm: DirectorLlmClient = {
      complete: () =>
        Promise.resolve(
          JSON.stringify({
            genderUpdates: [{ entityId: 'global:林三', gender: 'male' }],
          }),
        ),
    }
    const ok = setup({ llm: () => llm })
    const first = await ok.plugin.organize({ plan: basePlan(), config: live, catalog: { entities, constraints: [] } })
    const second = await ok.plugin.organize({ plan: basePlan(), config: live, catalog: { entities, constraints: [] } })
    expect([first.updatedGenders, second.updatedGenders]).toEqual([1, 1])
    const record = await ok.graphStore.loadOrCreate(identity, BOOK_KEY)
    const genders = record.constraints.filter((c) => c.kind === 'gender' && c.a === 'global:林三')
    expect(genders).toHaveLength(1)
    expect(genders[0]?.value).toBe('male')
    expect(genders[0]?.source).toBe('director')
  })

  it('organize：回执已到但调用方已取消 → 抛取消错且一条约束都不落盘', async () => {
    const plan = basePlan()
    const llm = controlledClient()
    const ok = setup({ llm: () => llm.client })
    const ctrl = new AbortController()
    const promise = ok.plugin.organize({
      plan,
      config: live,
      catalog: { entities, constraints: [] },
      signal: ctrl.signal,
    })
    ctrl.abort()
    llm.resolve(
      JSON.stringify({
        genderUpdates: [{ entityId: 'global:林三', gender: 'male' }],
      }),
    )
    await expect(promise).rejects.toThrow(/取消/)
    const record = await ok.graphStore.loadOrCreate(identity, BOOK_KEY)
    expect(record.constraints).toHaveLength(0)
  })

  it('organize：两端都认不出来的别名建议不落盘（不凭空造两行幽灵）', async () => {
    const plan = basePlan()
    const llm = controlledClient()
    const ok = setup({ llm: () => llm.client })
    const promise = ok.plugin.organize({
      plan,
      config: live,
      catalog: { entities, constraints: [] },
    })
    llm.resolve(
      JSON.stringify({
        aliasSuggestions: [{ a: '不明甲', b: '不明乙' }],
        fragmentPatches: [],
      }),
    )
    const summary = await promise
    expect(summary.mergedAliases).toBe(0)
    const record = await ok.graphStore.loadOrCreate(identity, BOOK_KEY)
    expect(record.constraints.some((c) => c.kind === 'alias')).toBe(false)
    expect(record.entities['global:不明甲']).toBeUndefined()
    expect(record.entities['global:不明乙']).toBeUndefined()
  })
})
