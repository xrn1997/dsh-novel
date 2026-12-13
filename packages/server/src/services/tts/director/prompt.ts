import type { TtsChapterPlan, TtsEmotionTag, TtsPlanFragment } from '@dsh-novel/shared/wire.js'
import { NARRATOR_ENTITY_ID } from '@dsh-novel/shared/wire.js'
import { DIRECTOR_EMOTION_TAGS } from './schema.js'

/**
 * 导演 prompt 的紧凑剧本构造：按章节时间序压出「全部对白 + ±1 邻接旁白」，再带上全书人物圣经。
 *
 * 与早先只切孤立低置信度窗口不同，剧本视角让模型看清整段对话的来龙去脉（谁刚进场、谁在发问、
 * 谁接下一句），一次产出五类结果：对白说话人/情绪补丁、漏抽新角色、跨章别名、误抽非角色词，
 * 以及角色性别修正。
 *
 * 总字数受 `SCRIPT_CHAR_BUDGET` 与 `maxFragments` 双重钳制：长章先保低置信度情景与上下文，
 * 再补齐其余对白，token 成本始终有硬上界。`selectDirectorCandidates` 仍作后台自动调度闸门。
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
  maxFragments: number
  entities?: readonly DirectorPromptEntity[]
  mode?: 'review' | 'organize'
}

export interface DirectorPrompt {
  /** 送交模型的完整文本：一段中文规则 + 一个紧凑 JSON 载荷。 */
  text: string
  /** 本批覆盖到的对白 / 内心独白片段 id。 */
  fragmentIds: readonly string[]
}

interface ScriptNarrationEntry {
  fragmentId: string
  paragraphIndex: number
  kind: 'narration'
  text: string
}

interface ScriptDialogueEntry {
  fragmentId: string
  paragraphIndex: number
  kind: 'dialogue' | 'inner-monologue'
  speakerId: string
  speakerName: string
  emotionTag: TtsEmotionTag
  confidence: number
  needsReview?: true
  text: string
}

type ScriptEntry = ScriptNarrationEntry | ScriptDialogueEntry

/** 单条剧本片段字符上限：够判别语气与说话线索，不让超长旁白占满预算。 */
const SCRIPT_ITEM_LIMIT = 180
/** 整份压缩剧本的字符硬上限：约对应 ~3.5k tokens 以内。 */
const SCRIPT_CHAR_BUDGET = 6000
/** 名册上限：长篇的章内龙套不该把 prompt 撑爆。 */
const CHARACTER_LIMIT = 60
/** 剧本无对白时（仅整理名册）附带的开头旁白片数。 */
const ORGANIZE_FALLBACK_NARRATION_LIMIT = 12

function clip(text: string, limit: number): string {
  const chars = Array.from(text)
  return chars.length <= limit ? text : `${chars.slice(0, limit).join('')}…`
}

function isCandidateFragment(fragment: TtsPlanFragment): boolean {
  if (fragment.kind === 'narration') return false
  const lowConfidence = fragment.isLowConfidence === true
  const unclearNeutral = fragment.kind === 'dialogue' && fragment.emotionTag === 'neutral' && fragment.confidence < 0.8
  return lowConfidence || unclearNeutral
}

/** 选中本批需复核的低置信度对白片段：按片序、受 `maxFragments` 钳制（亦作后台自动调度闸门）。 */
export function selectDirectorCandidates(plan: TtsChapterPlan, maxFragments: number): TtsPlanFragment[] {
  if (!Number.isFinite(maxFragments) || maxFragments <= 0) return []
  const out: TtsPlanFragment[] = []
  for (const fragment of plan.fragments) {
    if (!isCandidateFragment(fragment)) continue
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

function clippedTextLen(fragment: TtsPlanFragment): number {
  return Math.min(Array.from(fragment.text).length, SCRIPT_ITEM_LIMIT)
}

/** 按时间序压出剧本索引：优先保住低置信度对白及其 ±1 邻接，再补其余对白；总字数受硬上限控制。 */
function selectScriptIndices(
  fragments: readonly TtsPlanFragment[],
  maxFragments: number,
  mode: 'review' | 'organize',
): { indices: number[]; candidateIds: Set<string> } {
  const cap = Number.isFinite(maxFragments) && maxFragments > 0 ? Math.trunc(maxFragments) : 0
  const candidateIds = new Set<string>()
  const lowIndices: number[] = []
  const otherDialogueIndices: number[] = []

  for (const [index, fragment] of fragments.entries()) {
    if (fragment.kind === 'narration') continue
    if (isCandidateFragment(fragment)) {
      lowIndices.push(index)
      candidateIds.add(fragment.id)
    } else {
      otherDialogueIndices.push(index)
    }
  }

  if (lowIndices.length === 0 && otherDialogueIndices.length === 0) {
    if (mode !== 'organize') return { indices: [], candidateIds }
    const fallback: number[] = []
    let chars = 0
    for (let i = 0; i < fragments.length && fallback.length < ORGANIZE_FALLBACK_NARRATION_LIMIT; i += 1) {
      const f = fragments[i]
      if (f === undefined) continue
      const len = clippedTextLen(f)
      if (fallback.length > 0 && chars + len > SCRIPT_CHAR_BUDGET) break
      fallback.push(i)
      chars += len
    }
    return { indices: fallback, candidateIds }
  }

  if (cap === 0) return { indices: [], candidateIds }

  const anchorIndices = [...lowIndices, ...otherDialogueIndices].slice(0, cap)
  const included = new Set<number>()
  let budgetUsed = 0

  const tryAdd = (index: number): boolean => {
    if (index < 0 || index >= fragments.length || included.has(index)) return true
    const f = fragments[index]
    if (f === undefined) return true
    const cost = clippedTextLen(f)
    if (included.size > 0 && budgetUsed + cost > SCRIPT_CHAR_BUDGET) return false
    included.add(index)
    budgetUsed += cost
    return true
  }

  for (const anchor of anchorIndices) {
    tryAdd(anchor)
    tryAdd(anchor - 1)
    tryAdd(anchor + 1)
  }

  const indices = [...included].sort((a, b) => a - b)
  return { indices, candidateIds }
}

function scriptEntryOf(fragment: TtsPlanFragment, needsReview: boolean): ScriptEntry {
  if (fragment.kind === 'narration') {
    return {
      fragmentId: fragment.id,
      paragraphIndex: fragment.paragraphIndex,
      kind: 'narration',
      text: clip(fragment.text, SCRIPT_ITEM_LIMIT),
    }
  }
  return {
    fragmentId: fragment.id,
    paragraphIndex: fragment.paragraphIndex,
    kind: fragment.kind,
    speakerId: fragment.speakerId,
    speakerName: fragment.speakerName,
    emotionTag: fragment.emotionTag,
    confidence: fragment.confidence,
    ...(needsReview ? { needsReview: true } : {}),
    text: clip(fragment.text, SCRIPT_ITEM_LIMIT),
  }
}

/**
 * 组一份紧凑剧本请求：
 * - `characters`：四格角色名册（id / name / aliases / gender）；
 * - `script`：按章内片序排列的对白与 ±1 邻接旁白；
 * - `output`：五格 JSON 回执模板。
 */
export function buildDirectorPrompt(input: DirectorPromptInput): DirectorPrompt {
  const mode = input.mode ?? 'review'
  const fragments = input.plan.fragments
  const roster = rosterOf(input)
  const { indices, candidateIds } = selectScriptIndices(fragments, input.maxFragments, mode)
  const script: ScriptEntry[] = []
  const dialogueIds: string[] = []
  for (const index of indices) {
    const fragment = fragments[index]
    if (fragment === undefined) continue
    script.push(scriptEntryOf(fragment, candidateIds.has(fragment.id)))
    if (fragment.kind !== 'narration') dialogueIds.push(fragment.id)
  }

  const payload = {
    characters: roster.map((entity) => ({
      id: entity.speakerId,
      name: entity.displayName,
      aliases: [...entity.aliases],
      gender: entity.gender,
    })),
    script,
    output: {
      fragmentPatches: [
        {
          fragmentId: 'script 中的 fragmentId',
          speakerId: `人物名册 id、newEntities 新角色或 ${NARRATOR_ENTITY_ID}（可选）`,
          speakerName: '说话人名字（可选）',
          emotionTag: '十个情绪枚举之一（可选）',
          confidence: 0.9,
        },
      ],
      newEntities: [{ name: '剧本里新登场但名册缺少的角色名', gender: 'male | female | unknown' }],
      aliasSuggestions: [{ a: '现有称呼', b: '同一人的另一称呼' }],
      excludeEntities: ['characters 里确认不是人物的 id（地名/境界/成语/动作词/泛称群体）'],
      genderUpdates: [{ entityId: 'characters 中性别有误或 unknown 且可确定的 id', gender: 'male | female' }],
    },
  }
  const rules = [
    '你是中文网络小说的有声剧章节导演。请根据章节压缩剧本（对话与邻接旁白）和人物圣经，整理角色表并复核对白说话人与情绪。',
    '只输出一个 JSON 对象：不要 Markdown 代码围栏、不要解释、不要自由散文。',
    '只输出确实需要修改的条目：说话人和情绪均无误的片段不要放进 fragmentPatches；无改动的数组可省略或留空 []。',
    `fragmentId 只能取 script 中出现过的值；emotionTag 只能是：${DIRECTOR_EMOTION_TAGS.join(' / ')}。`,
    `重点关注 script 中标记 needsReview: true 的对白；若路人或群演误标给人名，请将 speakerId 设为 ${NARRATOR_ENTITY_ID}。`,
    'newEntities 只放规则遗漏的真实说话角色；aliasSuggestions 用于跨称呼合并同一人（如 林墨 与 林师兄）；excludeEntities 只列 characters 中确认非人物的词条；genderUpdates 用于修正 characters 中性别有误或为 unknown 且可由上下文、称谓或姓名明确判断的角色（仅列需修正的）。',
    '用户已经显式改过的性别、说话人、锁定音色与别名优先级最高，不要提出与之相反的建议；无法确定时宁可留空，不要编造。',
    '输出形状：',
  ].join('\n')
  return {
    text: `${rules}\n${JSON.stringify(payload)}`,
    fragmentIds: dialogueIds,
  }
}
