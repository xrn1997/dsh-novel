import { isNarratorSpeaker } from '../../../shared/wire.js'
import type { TtsEmotionTag } from '../../../shared/wire.js'

/**
 * 导演回执的严格运行时校验。
 *
 * 模型输出不是契约：可能裹 Markdown 围栏、编造 `fragmentId`、在十情绪枚举外造词、把
 * `confidence` 写成字符串或 1.4、把说话人塞成对象。本层只做两件事——
 * ① 去围栏 + `JSON.parse`（解析失败回 `null`，由插件整批静默回退规则版）；
 * ② 逐条校验，非法**单条**丢弃并计数（一条幻觉不拖垮整批，更不打断播放）。
 *
 * 校验是白名单：`fragmentId` 必须在本章片集里；`speakerId` 必须在当前实体表里（不在就只
 * 丢这个字段，保留合法 `speakerName`）；`emotionTag` 必须在 10 枚举里；`confidence` 必须是
 * `[0,1]` 有限数。字符串过安全闸（非空、限长、无控制字符）。
 */

/** 十个固定情绪标签的唯一运行时表：`Record<TtsEmotionTag, true>` 让漏一个就编译错。 */
const EMOTION_COVERAGE: Record<TtsEmotionTag, true> = {
  neutral: true,
  happy: true,
  sad: true,
  angry: true,
  fear: true,
  whisper: true,
  serious: true,
  sarcastic: true,
  excited: true,
  tender: true,
}

export const DIRECTOR_EMOTION_TAGS: readonly TtsEmotionTag[] =
  Object.keys(EMOTION_COVERAGE) as TtsEmotionTag[]

export interface DirectorFragmentPatch {
  fragmentId: string
  speakerId?: string
  speakerName?: string
  emotionTag?: TtsEmotionTag
  confidence: number
}

export interface DirectorAliasSuggestion {
  a: string
  b: string
}

export interface DirectorParseResult {
  patches: DirectorFragmentPatch[]
  aliases: DirectorAliasSuggestion[]
  /** 被逐条丢弃的片段补丁数（幻觉 id / 非法情绪 / 非法置信度 / 无有效字段）。 */
  droppedPatches: number
  /** 被逐条丢弃的别名对数。 */
  droppedAliases: number
}

type PlainRecord = Record<string, unknown>

/** 名字上限：中文人名 + 称谓足够；再长就是模型把整句塞进来了。 */
const NAME_LIMIT = 40
/** 实体 id 上限：`global:<名>` / `ch<章>:<名>` 的正常长度远小于此。 */
const ID_LIMIT = 120

/** 单批上限：只能覆盖低置信度窗口，超出就是模型在扩写契约。 */
const MAX_PATCHES = 200
const MAX_ALIASES = 50

function isPlainRecord(value: unknown): value is PlainRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 只读自有属性：模型回执里夹带原型链字段时不许被当成合法补丁。 */
function own(record: PlainRecord, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined
}

/** 控制字符逐个码点判：正则字符类里的 `\u0000-\u001f` 过不了本仓 lint 的 no-control-regex。 */
function hasControlChars(text: string): boolean {
  for (const char of text) {
    const code = char.codePointAt(0)
    if (code !== undefined && (code <= 0x1f || code === 0x7f)) return true
  }
  return false
}

function safeText(value: unknown, limit: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > limit || hasControlChars(trimmed)) return undefined
  return trimmed
}

/** 去围栏：优先取第一对 ``` 内的内容（允许 `json` / `JSON` 标记），否则原样 trim。 */
function stripCodeFence(raw: string): string {
  const trimmed = raw.trim()
  const fenced = /```[A-Za-z0-9_-]*\s*\n?([\s\S]*?)```/u.exec(trimmed)
  if (fenced?.[1] !== undefined) return fenced[1].trim()
  if (trimmed.startsWith('```')) {
    return trimmed.replace(/^```[A-Za-z0-9_-]*\s*\n?/u, '').replace(/```\s*$/u, '').trim()
  }
  return trimmed
}

function emotionOf(value: unknown, valid: readonly TtsEmotionTag[]): TtsEmotionTag | undefined {
  if (typeof value !== 'string') return undefined
  return valid.includes(value as TtsEmotionTag) ? (value as TtsEmotionTag) : undefined
}

function patchOf(
  entry: unknown,
  validFragmentIds: ReadonlySet<string>,
  validEntityIds: ReadonlySet<string>,
  validEmotionTags: readonly TtsEmotionTag[],
): DirectorFragmentPatch | undefined {
  if (!isPlainRecord(entry)) return undefined
  const rawFragmentId = own(entry, 'fragmentId')
  const fragmentId = typeof rawFragmentId === 'string' && validFragmentIds.has(rawFragmentId)
    ? rawFragmentId
    : undefined
  if (fragmentId === undefined) return undefined
  const confidence = own(entry, 'confidence')
  if (typeof confidence !== 'number' || !Number.isFinite(confidence)
    || confidence < 0 || confidence > 1) {
    return undefined
  }
  const speakerIdRaw = safeText(own(entry, 'speakerId'), ID_LIMIT)
  const speakerId = speakerIdRaw !== undefined && validEntityIds.has(speakerIdRaw) ? speakerIdRaw : undefined
  const speakerName = safeText(own(entry, 'speakerName'), NAME_LIMIT)
  const emotionTag = emotionOf(own(entry, 'emotionTag'), validEmotionTags)
  if (speakerId === undefined && speakerName === undefined && emotionTag === undefined) return undefined
  return {
    fragmentId,
    ...(speakerId === undefined ? {} : { speakerId }),
    ...(speakerName === undefined ? {} : { speakerName }),
    ...(emotionTag === undefined ? {} : { emotionTag }),
    confidence,
  }
}

function aliasOf(entry: unknown): DirectorAliasSuggestion | undefined {
  if (!isPlainRecord(entry)) return undefined
  // 严格两键：`{a,b}` 之外的第三键是模型在扩写契约，不收。
  const keys = Object.keys(entry).sort()
  if (keys.length !== 2 || keys[0] !== 'a' || keys[1] !== 'b') return undefined
  const a = safeText(own(entry, 'a'), NAME_LIMIT)
  const b = safeText(own(entry, 'b'), NAME_LIMIT)
  if (a === undefined || b === undefined || a === b) return undefined
  if (isNarratorSpeaker(a) || isNarratorSpeaker(b)) return undefined
  return { a, b }
}

/**
 * 解析一次导演回执。`null` = 整批不可用（非法 JSON / 顶层不是 plain object）；
 * 空批是合法结果（模型没找到可改的地方）。本函数不抛，任何单条异常都折进 dropped 计数。
 */
export function parseDirectorResponse(
  rawText: string,
  validFragmentIds: ReadonlySet<string>,
  validEntityIds: ReadonlySet<string>,
  validEmotionTags: readonly TtsEmotionTag[] = DIRECTOR_EMOTION_TAGS,
): DirectorParseResult | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(stripCodeFence(rawText)) as unknown
  } catch {
    return null
  }
  if (!isPlainRecord(parsed)) return null
  const patches: DirectorFragmentPatch[] = []
  let droppedPatches = 0
  const seen = new Set<string>()
  const rawPatches = own(parsed, 'fragmentPatches')
  if (Array.isArray(rawPatches)) {
    droppedPatches += Math.max(0, rawPatches.length - MAX_PATCHES)
    for (const entry of rawPatches.slice(0, MAX_PATCHES)) {
      const patch = patchOf(entry, validFragmentIds, validEntityIds, validEmotionTags)
      if (patch === undefined) {
        droppedPatches += 1
        continue
      }
      if (seen.has(patch.fragmentId)) {
        droppedPatches += 1
        continue
      }
      seen.add(patch.fragmentId)
      patches.push(patch)
    }
  }
  const aliases: DirectorAliasSuggestion[] = []
  let droppedAliases = 0
  const rawAliases = own(parsed, 'aliasSuggestions')
  if (Array.isArray(rawAliases)) {
    droppedAliases += Math.max(0, rawAliases.length - MAX_ALIASES)
    for (const entry of rawAliases.slice(0, MAX_ALIASES)) {
      const alias = aliasOf(entry)
      if (alias === undefined) droppedAliases += 1
      else aliases.push(alias)
    }
  }
  return { patches, aliases, droppedPatches, droppedAliases }
}