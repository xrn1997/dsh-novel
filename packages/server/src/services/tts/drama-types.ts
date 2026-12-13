/** 整章有声剧导出的共享类型与具名错误。 */
import type { SynthesisReceipt, SynthesisRequest } from '@dsh-novel/shared/wire.js'
import type { JobHost } from '../jobs/job-holder.js'
import type { EntityAgeHint } from './planner/types.js'

// ── 类型 ────────────────────────────────────────────────────────────────

/** 声线提示词需要的角色先验（来自图谱 `StoredEntityRecord` 的投影）。 */
export interface DramaVoiceEntity {
  speakerId: string
  displayName: string
  genderScore: number
  ageHint: EntityAgeHint
  roleTier?: 'main' | 'supporting' | 'extra'
}

/** 一章里真正要合成的一片：已把「音色还是提示词」选好。 */
export interface DramaSegment {
  fragmentId: string
  paragraphIndex: number
  text: string
  /** 角色说话人标识（旁白片段省略，避免 TtsService 误判为角色音色）。 */
  speakerId?: string
  voice?: string
  instruction?: string
  voiceDesignPrompt?: string
  pauseBeforeMs: number
  pauseAfterMs: number
}

/** 一个已合成片段 + 它前后的停顿；拼接只认这两格。 */
export interface DramaAudioPart {
  bytes: Buffer
  pauseBeforeMs: number
  pauseAfterMs: number
}

export type DramaAudioCodec = 'wav' | 'mp3'

export type DramaAudioFailureCode = 'empty-audio' | 'unsupported-codec' | 'mixed-codecs' | 'format-mismatch'

export interface DramaAudioFailure {
  ok: false
  code: DramaAudioFailureCode
  message: string
}

export interface DramaAudioSuccess {
  ok: true
  bytes: Buffer
  mediaType: 'audio/wav' | 'audio/mpeg'
  codec: DramaAudioCodec
  warnings: string[]
}

export type DramaAudioAssembly = DramaAudioSuccess | DramaAudioFailure

/** 导出任务入口：整章定位 + 已排好的分片 + 旁白兜底音色。 */
export interface DramaExportStart {
  bookKey: string
  chapterIndex: number
  engineId: string
  segments: readonly DramaSegment[]
  narratorVoice?: string
  rate?: number
}

/** 运行中重复提交：由路由层翻成可行动错误（不排队——一次只导一章，取消键才只有一个主人）。 */
export class DramaExportBusyError extends Error {
  constructor() {
    super('已有整章有声剧导出任务在运行，先取消或等它结束')
    this.name = new.target.name
  }
}

/** 导出失败的结构化原因（`code` 进快照的 `errorCode`，文案进 `error`）。 */
export class DramaExportError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = new.target.name
    this.code = code
  }
}

/** 下载读口：字节 + MIME + 文件名（路由据此写 Content-Disposition）。 */
export interface DramaAudioResource {
  bytes: Buffer
  mediaType: string
  fileName: string
}

export interface DramaExporterDeps {
  /** 输出目录（`<dataDir>/drama-export`）；null = 只在内存里保留最近两份（直装缝 / 单测）。 */
  dir: string | null
  synthesize(request: SynthesisRequest, opts?: { signal?: AbortSignal }): Promise<SynthesisReceipt>
  loadAudio(key: string): Promise<{ bytes: Buffer; mediaType: string } | null>
  host?: JobHost
  now?: () => number
  uuid?: () => string
  concurrency?: number
  /** 测试注入：默认 `writeFileAtomicBytes`。 */
  writeBytes?: (file: string, bytes: Uint8Array) => Promise<void>
}
