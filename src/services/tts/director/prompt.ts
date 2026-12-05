import type { TtsChapterPlan, TtsPlanFragment } from '../../../shared/wire.js'
import { NARRATOR_ENTITY_ID } from '../../../shared/wire.js'
import { DIRECTOR_EMOTION_TAGS } from './schema.js'

/**
 * 导演 prompt 的紧凑构造：只送「低置信度对白」窗口，不送整章全本。
 *
 * 选片两条判据（与规划器的「拿不准」标记同义）：
 * ① `isLowConfidence === true`（连续无标签乒乓、`fallback-narrator`、模糊呼语等）；
 * ② 中性情绪的对白且 `confidence < 0.8`（规则给了情绪但证据不足）。
 *
 * 每个候选带前后各 ±2 片的紧凑上下文与全书人物名册（只四格：id / 名字 / 别名 / 性别）；
 * 文本按字数截断，候选数由 `ttsDirectorMaxFragments` 钳制——每章 token 成本因此有硬上界。
 */

/** 人物名册的一格：只保留判别说话人真正需要的四格，音色与计数不进 prompt。 */
export interface DirectorPromptEntity {
  speakerId: string
  displayName: string
  aliases: readonly string[]
  gender: 'male' | 'female' | 'unknown'
}

export interface DirectorPromptInput {
  plan: TtsChapterPlan
  paragraphs: readonly string[]
  maxFragments: number
  entities?: readonly DirectorPromptEntity[]
}

export interface DirectorPrompt {
  /** 送交模型的完整文本：一段中文规则 + 一个紧凑 JSON 载荷。 */
  text: string
  /** 本批候选的片段 id（调用方据此构造 `validFragmentIds`，测试据此断言窗口）。 */
  fragmentIds: readonly string[]
}

/** 候选正文上限：够判别语气，又不会把一段几千字的长章塞满上下文。 */
const CANDIDATE_TEXT_LIMIT = 160
/** 上下文片段上限：旁白锚点只要够看出「谁在场、谁在应」。 */
const CONTEXT_TEXT_LIMIT = 80
/** 名册上限：长篇的章内龙套不该把 prompt 撑爆。 */
const CHARACTER_LIMIT = 60
/** 上下文半径：前后各两片。 */
const CONTEXT_RADIUS = 2

function clip(text: string, limit: number): string {
  const chars = Array.from(text)
  return chars.length <= limit ? text : `${chars.slice(0, limit).join('')}…`
}

/** 选中本批送审的片段：按片序、受 `maxFragments` 钳制。 */
export function selectDirectorCandidates(
  plan: TtsChapterPlan, maxFragments: number,
): TtsPlanFragment[] {
  if (!Number.isFinite(maxFragments) || maxFragments <= 0) return []
  const out: TtsPlanFragment[] = []
  for (const fragment of plan.fragments) {
    if (fragment.kind === 'narration') continue
    const lowConfidence = fragment.isLowConfidence === true
    const unclearNeutral = fragment.kind === 'dialogue'
      && fragment.emotionTag === 'neutral'
      && fragment.confidence < 0.8
    if (!lowConfidence && !unclearNeutral) continue
    out.push(fragment)
    if (out.length >= Math.trunc(maxFragments)) break
  }
  return out
}

/** 图谱实体 + 本章 castSummary → prompt 名册（四格，按 id 去重；图谱优先）。 */
function rosterOf(input: DirectorPromptInput): DirectorPromptEntity[] {
  const byId = new Map<string, DirectorPromptEntity>()
  for (const entity of input.entities ?? []) {
    if (entity.speakerId === NARRATOR_ENTITY_ID || byId.has(entity.speakerId)) continue
    byId.set(entity.speakerId, {
      speakerId: entity.speakerId,
      displayName: entity.displayName,
      aliases: [...entity.aliases],
      gender: entity.gender,
    })
    if (byId.size >= CHARACTER_LIMIT) break
  }
  // 本章第一页时图谱还没有历史实体：castSummary 是本批唯一能给出的已知角色名单。
  for (const item of input.plan.castSummary) {
    if (item.speakerId === NARRATOR_ENTITY_ID || byId.has(item.speakerId)) continue
    byId.set(item.speakerId, {
      speakerId: item.speakerId,
      displayName: item.speakerName,
      aliases: [],
      gender: 'unknown',
    })
    if (byId.size >= CHARACTER_LIMIT) break
  }
  return [...byId.values()]
}

function contextEntry(fragment: TtsPlanFragment): {
  fragmentId: string
  kind: TtsPlanFragment['kind']
  speakerName: string
  text: string
} {
  return {
    fragmentId: fragment.id,
    kind: fragment.kind,
    speakerName: fragment.speakerName,
    text: clip(fragment.text, CONTEXT_TEXT_LIMIT),
  }
}

/**
 * 组一份请求：候选人只来自 `selectDirectorCandidates`；上下文窗口按章内片序取 ±2，
 * 同一候选的前后文各自按原顺序切片（不跨候选重排，模型看到的就是真实邻接）。
 */
export function buildDirectorPrompt(input: DirectorPromptInput): DirectorPrompt {
  const fragments = input.plan.fragments
  const candidates = selectDirectorCandidates(input.plan, input.maxFragments)
  const roster = rosterOf(input)
  const payload = {
    characters: roster.map((entity) => ({
      id: entity.speakerId,
      name: entity.displayName,
      aliases: [...entity.aliases],
      gender: entity.gender,
    })),
    candidates: candidates.map((fragment) => {
      const index = fragments.indexOf(fragment)
      const before = index < 0 ? [] : fragments.slice(Math.max(0, index - CONTEXT_RADIUS), index)
      const after = index < 0 ? [] : fragments.slice(index + 1, index + 1 + CONTEXT_RADIUS)
      return {
        fragmentId: fragment.id,
        text: clip(fragment.text, CANDIDATE_TEXT_LIMIT),
        kind: fragment.kind,
        speakerId: fragment.speakerId,
        speakerName: fragment.speakerName,
        emotionTag: fragment.emotionTag,
        confidence: fragment.confidence,
        before: before.map(contextEntry),
        after: after.map(contextEntry),
      }
    }),
    output: {
      fragmentPatches: [{
        fragmentId: '候选里的 fragmentId',
        speakerId: '人物名册里的 id（可选）',
        speakerName: '说话人名字（可选）',
        emotionTag: '十个情绪枚举之一（可选）',
        confidence: 0.9,
      }],
      aliasSuggestions: [{ a: '现有称呼', b: '同一人的另一称呼' }],
    },
  }
  const rules = [
    '你是中文网络小说的有声剧章节导演。只复核下列低置信度对白片段的说话人与情绪。',
    '只输出一个 JSON 对象：不要 Markdown 代码围栏、不要解释、不要自由散文。',
    'fragmentId 只能取 candidates 里给出的值；emotionTag 只能是：'
      + DIRECTOR_EMOTION_TAGS.join(' / ') + '。',
    '用户已经改过的说话人与别名优先级最高，不要提出与之相反的建议。',
    '无法确定时宁可留空，不要编造 id、别名或说话人。',
    '输出形状：',
  ].join('\n')
  return {
    text: `${rules}\n${JSON.stringify(payload)}`,
    fragmentIds: candidates.map((fragment) => fragment.id),
  }
}