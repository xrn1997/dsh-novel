/** 有声剧选角面与整章导出读面。 */
import type { TtsCastGender } from './cast-gender.js'
import type { BookIdentity } from './wire-values-content.js'
import type { TtsMode } from './wire-values-tts.js'

// ── 有声剧选角面（/tts/cast 与用户纠错账）──────────────────────────────

/** 图谱里的角色层级（选角保护 MAIN、章内临时角色恒 EXTRA）。 */
export type TtsCastRoleTier = 'main' | 'supporting' | 'extra'

/** 年龄线索（与 Node 半规划器 `EntityAgeHint` 同一张表；wire 独立声明，浏览器半不 import 服务层）。 */
export type TtsCastAgeHint = 'child' | 'teen' | 'adult' | 'elder' | 'unknown'

/** 一条可持久化的用户约束种类（`age` 只由规则 / 导演产生，不给用户写口）。 */
export type TtsCastWritableConstraintKind = 'speaker-override' | 'alias' | 'not-same' | 'gender' | 'exclude-entity'
/** 图谱里可能出现的约束种类（读面比写口宽：规则 / 导演产生的 age 也要如实投影）。 */
export type TtsCastConstraintKind = TtsCastWritableConstraintKind | 'age'

/** 选角视图里的一个角色（book 级图谱投影 + 当前引擎的音色/锁定状态）。 */
export interface TtsCastEntityView {
  entityId: string
  displayName: string
  aliases: string[]
  mentionCount: number
  dialogueCount: number
  genderScore: number
  /** 显式性别覆盖（user / director）；null = 当前只有规则推断。切换性别时据此区分循环起点。 */
  genderOverride: TtsCastGender | null
  ageHint: TtsCastAgeHint
  roleTier: TtsCastRoleTier
  /** 当前引擎上的锁定音色；null = 没有锁。 */
  voiceId: string | null
  locked: boolean
  /** 本书在别的引擎上锁过，但当前引擎没命中（切回旧引擎原锁仍在）。 */
  lockMissingOnEngine: boolean
  /**
   * 是否够格进演员表主表（视图层判据，见 `services/tts/graph/entity-admission.ts`）：
   * 说过话 / 被提过两次 / 用户锁过音色或用约束引用过。false = 未确认，界面另置。
   */
  admitted: boolean
}

/** 用户纠错账的一行（weight 不投：JSON 装不下 Infinity，且界面按 source 说话）。 */
export interface TtsCastConstraintView {
  id: string
  kind: TtsCastConstraintKind
  a: string
  b: string | null
  value: string | null
  chapterIndex: number | null
  fragmentId: string | null
  source: 'rule' | 'user' | 'director'
}

/** 一本疑似「同一本书改了书名」的只读候选：只提示，不合并，不参与身份键。 */
export interface TtsTitleRewriteSuggestion {
  storageKey: string
  title: string
  author: string
}

/** `POST /tts/cast/organize` 的请求体：用已选导演模型整理本书演员表与当前章对白。 */
export interface TtsCastOrganizeBody {
  bookKey: string
  engine: string
  chapterIndex?: number
}

/** 一次 AI 整理演员表的五类调整计数。 */
export interface TtsCastOrganizeSummary {
  addedEntities: number
  mergedAliases: number
  excludedEntities: number
  updatedGenders: number
  patchedFragments: number
}

/** `POST /tts/cast/organize` 的回执：最新选角视图 + 本次整理计数。 */
export interface TtsCastOrganizeResult {
  view: TtsBookCastView
  summary: TtsCastOrganizeSummary
}

/** `GET/PUT /tts/cast` 与 `POST /tts/cast/constraint` 的完整值（写完返回最新视图）。 */
export interface TtsBookCastView {
  identity: BookIdentity
  storageKey: string
  graphRevision: number
  mode: TtsMode
  narratorVoiceId: string | null
  /** 有分引擎旁白记录时，当前目录未选表示使用默认音色，不回读其他目录的存档。 */
  narratorScoped?: true
  entities: TtsCastEntityView[]
  constraints: TtsCastConstraintView[]
  /**
   * 已录入角色图谱的章数（`recordedChapterHashes` 条目数）：按已生成过章计划并解析入图的章计
   * （含章尾预解析的下一章），不是全书人物表。读它才知道「这张演员表基于多少内容」。
   */
  chaptersRecorded: number
  /** 同作者下书名存在前缀 / 包含关系的其它图谱；只供改名提示，绝不静默合并。 */
  titleRewriteSuggestions: TtsTitleRewriteSuggestion[]
}

// ── 整章有声剧导出（后台任务读面）──────────────────────────────────────

/** 一次整章导出的快照：进度、告警、结构化失败码与下载键都在这一份里。`dl` 不另开第二个读口。 */
export type TtsDramaExportView = (
  | { phase: 'running'; finishedAt?: never; downloadKey?: never; error?: never; errorCode?: never }
  | { phase: 'done'; finishedAt: number; downloadKey: string; error?: never; errorCode?: never }
  | { phase: 'failed'; finishedAt: number; downloadKey?: never; error: string; errorCode: string }
  | { phase: 'cancelled'; finishedAt: number; downloadKey?: never; error: string; errorCode?: never }
) & {
  id: string
  bookKey: string
  chapterIndex: number
  engineId: string
  done: number
  total: number
  /** 导出告警（单片旁白兜底、MP3 静音省略等）：失败半径 = 那一片，不阻断整章。 */
  warnings: string[]
  /** `phase === 'failed'` 时的可行动原因与稳定错误码（混编 / 格式不一致 / 空章等）。 */
  /** 完成后的下载键（= 任务 id）与文件名；失败 / 取消缺席。 */
  fileName?: string
  mediaType?: string
  byteLength?: number
  startedAt: number
}

/** `POST /tts/drama-export` 的请求体：整章定位 + 可选旁白音色 / 模式。 */
export interface TtsDramaExportStartBody {
  bookKey: string
  chapterIndex: number
  engineId: string
  voice?: string
  mode?: TtsMode
}
