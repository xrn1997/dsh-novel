import { describe, test } from 'vitest'
import { planChapter } from '@dsh-novel/server/services/tts/planner/chapter-planner.js'
import { extractMentions } from '@dsh-novel/server/services/tts/planner/mention.js'
import { attributeSpeakers } from '@dsh-novel/server/services/tts/planner/constraints.js'
import { splitParagraphs } from '@dsh-novel/server/services/tts/planner/splitter.js'
import { resolveEntities } from '@dsh-novel/server/services/tts/graph/entity-resolver.js'
import { SlotCaster } from '@dsh-novel/server/services/tts/casting/slot-caster.js'
import type { EntityConstraint, PlanFragmentDraft } from '@dsh-novel/server/services/tts/planner/types.js'
import type { TtsSourceProfile, TtsVoice } from '@dsh-novel/shared/wire.js'

const NAMES = ['林明远', '苏晴', '赵虎', '周长老', '白灵儿', '陈墨', '陆玄', '沈冰', '唐山', '叶尘'] as const

const paragraphs: string[] = Array.from({ length: 120 }, (_, i) => {
  const a = NAMES[i % NAMES.length] ?? '林明远'
  const b = NAMES[(i + 1) % NAMES.length] ?? '苏晴'
  if (i % 3 === 0) return `${a}皱起眉头，沉声道：“${b}，今日这阵法绝不可轻视，务必小心行事。”`
  if (i % 3 === 1) return `“放心吧，师兄。”${b}微微一笑，随即收起长剑，“我已经安排妥当了。”`
  return `${a}转身望向远方山谷，只见灵气翻涌不止，心中暗暗盘算着接下来的每一步计划。`
})

const profile: TtsSourceProfile = {
  tier: 'T2',
  voiceCountSameLang: 8,
  instructionKind: 'free',
  hasAudioTags: false,
  hasServerRate: true,
  hasVoiceDesign: false,
  profileFingerprint: 'bench-t2',
}

const constraints: EntityConstraint[] = Array.from({ length: 60 }, (_, i) => ({
  id: `c-${i}`,
  kind: i % 3 === 0 ? 'alias' : i % 3 === 1 ? 'not-same' : 'gender',
  a: NAMES[i % NAMES.length] ?? '林明远',
  ...(i % 3 === 2 ? { value: i % 2 === 0 ? 'male' : 'female' } : { b: NAMES[(i + 3) % NAMES.length] ?? '苏晴' }),
  weight: 1,
  source: 'rule',
  createdAt: i,
}))

const voices: TtsVoice[] = Array.from({ length: 10 }, (_, i) => ({
  id: `voice-${i}`,
  name: `音色 ${i}`,
}))

const preSplit = splitParagraphs(paragraphs, 1)
const preMentions = extractMentions(paragraphs, 1)
const preAttribution = attributeSpeakers({
  fragments: preSplit.fragments,
  mentions: preMentions,
  chapterIndex: 1,
  constraints,
})
const preDrafts: PlanFragmentDraft[] = preAttribution.fragments.map((attributed) => ({
  ...attributed.fragment,
  speakerEntityId: attributed.speakerEntityId,
  speakerDisplayName: attributed.speakerDisplayName,
  confidence: attributed.confidence,
  attributionSource: attributed.attributionSource,
  emotionTag: 'neutral',
  pauseBeforeMs: 0,
  pauseAfterMs: 150,
  isLowConfidence: attributed.isLowConfidence,
}))
const preResolved = resolveEntities(preMentions, constraints, preDrafts, 1)

const logResult = (r: { name: string; latency: { mean: number; p99: number }; throughput: { mean: number } }): void => {
  console.log(
    `[BENCH] ${r.name} | mean=${r.latency.mean.toFixed(3)}ms | p99=${r.latency.p99.toFixed(3)}ms | ops/s=${r.throughput.mean.toFixed(1)}`,
  )
}

describe('tts planner & caster hot paths', () => {
  test('extractMentions (120 paragraphs, ~4,800 chars)', async ({ bench }) => {
    const r = await bench('tts.extractMentions', () => {
      extractMentions(paragraphs, 1)
    }).run({ time: 300 })
    logResult(r)
  })

  test('attributeSpeakers (120 paragraphs + 60 constraints)', async ({ bench }) => {
    const r = await bench('tts.attributeSpeakers', () => {
      attributeSpeakers({
        fragments: preSplit.fragments,
        mentions: preMentions,
        chapterIndex: 1,
        constraints,
      })
    }).run({ time: 300 })
    logResult(r)
  })

  test('resolveEntities (60 constraints)', async ({ bench }) => {
    const r = await bench('tts.resolveEntities', () => {
      resolveEntities(preMentions, constraints, preDrafts, 1)
    }).run({ time: 300 })
    logResult(r)
  })

  test('SlotCaster.cast (10 voices)', async ({ bench }) => {
    const r = await bench('tts.SlotCaster.cast', () => {
      const caster = new SlotCaster()
      caster.cast({
        engineId: 'bench:t2',
        chapterIndex: 1,
        fragments: preResolved.fragments,
        entities: preResolved.entities,
        availableVoices: voices,
        narratorVoiceId: 'voice-0',
        storedEntities: {},
      })
    }).run({ time: 300 })
    logResult(r)
  })

  test('planChapter end-to-end T2', async ({ bench }) => {
    const r = await bench('tts.planChapter (T2)', () => {
      planChapter({
        bookIdentityKey: 'bench-book',
        chapterIndex: 1,
        paragraphs,
        profile,
        constraints,
      })
    }).run({ time: 300 })
    logResult(r)
  })
})
