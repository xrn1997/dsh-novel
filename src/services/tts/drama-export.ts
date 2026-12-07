import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { SynthesisReceipt, SynthesisRequest, TtsChapterPlan, TtsDramaExportView } from '../../shared/wire.js'
import { genderOfCastScore } from '../../shared/cast-gender.js'
import { writeFileAtomicBytes } from '../cache/storage.js'
import { log } from '../http/log.js'
import { HostTie } from '../jobs/job-holder.js'
import type { JobHost } from '../jobs/job-holder.js'
import type { BookNarrationTone, EntityAgeHint } from './planner/types.js'
import { NARRATOR_ENTITY_ID } from './planner/types.js'

/**
 * 整章有声剧导出：**唯一**允许对 `profile.hasVoiceDesign === true` 的引擎下发
 * `voiceDesignPrompt` 的通路（逐片即时流式仍按 T0 隔离）。
 *
 * 三段职责：
 * ① 纯函数层：`buildVoiceDesignPrompt` / `planDramaSegments` / `assembleDramaAudio`——可单测，
 *    不碰网络与时钟；
 * ② 拼接前的格式门：WAV 只认 RIFF/PCM 且采样率/声道/位深全一致，MP3 只认同一 MPEG 版本/
 *    层/采样率/声道模式；WAV 与 MP3 混杂或未知字节一律**结构化失败**，绝不把 MP3 字节硬拼进
 *    WAV 头后面；
 * ③ 后台任务：`HostTie`（`novel-drama-export`）上报进度、协作式取消（在途合成经 AbortSignal
 *    立即停），取消后不产出下载键。
 *
 * 静音填充：WAV 按 `prev.pauseAfterMs + next.pauseBeforeMs` 写真实零样本帧并重算头；MP3 没有
 * 可移植的静音帧写法，省略帧间停顿并在 `warnings` 里如实留痕（绝不伪造一段静音字节）。
 */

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

export type DramaAudioFailureCode =
  | 'empty-audio'
  | 'unsupported-codec'
  | 'mixed-codecs'
  | 'format-mismatch'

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

// ── 声线提示词与分片规划（纯函数）─────────────────────────────────────────

const AGE_PROMPT: Readonly<Record<EntityAgeHint, string>> = {
  child: 'child',
  teen: 'teenage',
  adult: 'adult',
  elder: 'elderly',
  unknown: 'age-ambiguous',
}

const ROLE_PROMPT: Readonly<Record<'main' | 'supporting' | 'extra', string>> = {
  main: 'leading character',
  supporting: 'supporting character',
  extra: 'minor character',
}

/**
 * 角色声线提示词（稳定英文）：只说音色与演法，不把剧情文本塞进去。
 * 同一实体 + 同一书级基调恒等——VoiceDesign 引擎按角色复用声线时不能每章换一个人。
 */
export function buildVoiceDesignPrompt(entity: DramaVoiceEntity, tone: BookNarrationTone): string {
  if (entity.speakerId === NARRATOR_ENTITY_ID) {
    return `A clear narration voice for audiobook storytelling with a ${tone} tone; `
      + 'steady pacing, natural articulation, no character acting.'
  }
  const castGender = genderOfCastScore(entity.genderScore)
  const gender = castGender === 'unknown' ? 'gender-neutral' : castGender
  const age = AGE_PROMPT[entity.ageHint]
  const role = ROLE_PROMPT[entity.roleTier ?? 'supporting']
  return `A ${age} ${gender} voice for a ${role}, with a ${tone} tone; `
    + 'stable timbre, clear diction, expressive but not theatrical.'
}

function fallbackEntityOf(speakerId: string, displayName: string): DramaVoiceEntity {
  return {
    speakerId,
    displayName,
    genderScore: 0,
    ageHint: 'unknown',
    roleTier: speakerId === NARRATOR_ENTITY_ID ? 'supporting' : 'extra',
  }
}

/**
 * 把章计划翻成导出分片：VoiceDesign 引擎走提示词（不下发稳定音色），其余引擎沿用计划里的
 * 音色 / 指令。空白片跳过（不产空语音），片段文本保持原样（无损）。
 */
export function planDramaSegments(plan: TtsChapterPlan, opts: {
  hasVoiceDesign: boolean
  entities: Readonly<Record<string, DramaVoiceEntity>>
  tone: BookNarrationTone
  narratorVoice?: string
}): DramaSegment[] {
  const segments: DramaSegment[] = []
  for (const fragment of plan.fragments) {
    if (fragment.text.trim() === '') continue
    const isNarration = fragment.kind === 'narration' || fragment.speakerId === NARRATOR_ENTITY_ID
    const base = {
      fragmentId: fragment.id,
      paragraphIndex: fragment.paragraphIndex,
      text: fragment.text,
      pauseBeforeMs: fragment.pauseBeforeMs,
      pauseAfterMs: fragment.pauseAfterMs,
      ...(isNarration ? {} : { speakerId: fragment.speakerId }),
    }
    if (opts.hasVoiceDesign) {
      const entity = (Object.hasOwn(opts.entities, fragment.speakerId)
        ? opts.entities[fragment.speakerId]
        : undefined) ?? fallbackEntityOf(fragment.speakerId, fragment.speakerName)
      segments.push({
        ...base,
        voiceDesignPrompt: buildVoiceDesignPrompt(entity, opts.tone),
        ...(fragment.instruction === undefined ? {} : { instruction: fragment.instruction }),
      })
      continue
    }
    const voice = fragment.voiceId ?? opts.narratorVoice
    segments.push({
      ...base,
      ...(voice === undefined ? {} : { voice }),
      ...(fragment.instruction === undefined ? {} : { instruction: fragment.instruction }),
    })
  }
  return segments
}

// ── WAV（RIFF/PCM）───────────────────────────────────────────────────────

interface WavFormat {
  channels: number
  sampleRate: number
  bitsPerSample: number
  blockAlign: number
}

interface WavSegment {
  format: WavFormat
  data: Buffer
}

/** 读 RIFF/WAVE：只认 PCM（含 WAVE_FORMAT_EXTENSIBLE 的 PCM 子格式）；结构不完整返回 null。 */
function readWav(bytes: Buffer): WavSegment | null {
  if (bytes.length < 12) return null
  if (bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE') return null
  let offset = 12
  let format: WavFormat | undefined
  let data: Buffer | undefined
  while (offset + 8 <= bytes.length) {
    const id = bytes.toString('ascii', offset, offset + 4)
    const size = bytes.readUInt32LE(offset + 4)
    const start = offset + 8
    const end = start + size
    if (end > bytes.length) return null
    if (id === 'fmt ' && size >= 16) {
      let audioFormat = bytes.readUInt16LE(start)
      const channels = bytes.readUInt16LE(start + 2)
      const sampleRate = bytes.readUInt32LE(start + 4)
      const blockAlign = bytes.readUInt16LE(start + 12)
      const bitsPerSample = bytes.readUInt16LE(start + 14)
      if (audioFormat === 0xfffe && size >= 40) {
        // WAVE_FORMAT_EXTENSIBLE：SubFormat GUID 的前两字节才是真格式号。
        audioFormat = bytes.readUInt16LE(start + 24)
      }
      if (audioFormat !== 1) return null
      format = { channels, sampleRate, bitsPerSample, blockAlign }
    } else if (id === 'data' && data === undefined) {
      data = bytes.subarray(start, end)
    }
    offset = end + (size % 2)
  }
  if (format === undefined || data === undefined) return null
  if (format.channels <= 0 || format.channels > 32) return null
  if (format.sampleRate <= 0) return null
  if (format.bitsPerSample <= 0 || format.bitsPerSample % 8 !== 0 || format.bitsPerSample > 32) return null
  const blockAlign = format.channels * (format.bitsPerSample / 8)
  if (format.blockAlign !== blockAlign) return null
  // 病态头：`sampleRate * blockAlign` 写回 canonical 头时是 uint32，溢出会抛 RangeError 逃出结构化失败
  if (format.sampleRate * blockAlign > 0xffff_ffff) return null
  if (data.length % blockAlign !== 0) return null
  return { format: { ...format, blockAlign }, data }
}

/** 写 44 字节 canonical PCM 头（RIFF + fmt 16 + data）；奇数长度补一个 pad 字节。 */
function wavBytesOf(format: WavFormat, data: Buffer): Buffer {
  const pad = data.length % 2
  const header = Buffer.alloc(44)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(36 + data.length + pad, 4)
  header.write('WAVE', 8, 'ascii')
  header.write('fmt ', 12, 'ascii')
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(format.channels, 22)
  header.writeUInt32LE(format.sampleRate, 24)
  header.writeUInt32LE(format.sampleRate * format.blockAlign, 28)
  header.writeUInt16LE(format.blockAlign, 32)
  header.writeUInt16LE(format.bitsPerSample, 34)
  header.write('data', 36, 'ascii')
  header.writeUInt32LE(data.length, 40)
  return pad === 0
    ? Buffer.concat([header, data])
    : Buffer.concat([header, data, Buffer.alloc(1)])
}

/**
 * 一段 PCM 静音。8-bit 是**无符号** PCM：零电平是 `0x80`，填 `0x00` 等于把波形拉到负满幅，
 * 片间听感是一下爆音；16 / 24 / 32-bit 有符号 PCM 的零电平才是 `0x00`。
 */
function silenceOf(format: WavFormat, byteLength: number): Buffer {
  const silence = Buffer.alloc(byteLength)
  if (format.bitsPerSample === 8) silence.fill(0x80)
  return silence
}

// ── MP3（ID3 + MPEG 帧）─────────────────────────────────────────────────

interface Mp3Format {
  version: 1 | 2 | 2.5
  layer: 1 | 2 | 3
  sampleRate: number
  channelMode: number
}

interface Mp3Segment {
  format: Mp3Format
  /** 去掉 ID3v2 头 / ID3v1 尾之后的裸 MPEG 字节。 */
  frames: Buffer
}

const MP3_SAMPLE_RATES: Readonly<Record<string, readonly number[]>> = {
  '1': [44100, 48000, 32000],
  '2': [22050, 24000, 16000],
  '2.5': [11025, 12000, 8000],
}

function syncsafeSize(bytes: Buffer, offset: number): number {
  const b0 = (bytes[offset] ?? 0) & 0x7f
  const b1 = (bytes[offset + 1] ?? 0) & 0x7f
  const b2 = (bytes[offset + 2] ?? 0) & 0x7f
  const b3 = (bytes[offset + 3] ?? 0) & 0x7f
  return (b0 << 21) | (b1 << 14) | (b2 << 7) | b3
}

/** 剥掉开头的 ID3v2（可能有多个）；footer 标志位 0x10 时多 10 字节。 */
function stripLeadingId3(bytes: Buffer): Buffer {
  let offset = 0
  while (offset + 10 <= bytes.length && bytes.toString('ascii', offset, offset + 3) === 'ID3') {
    const flags = bytes[offset + 5] ?? 0
    const size = syncsafeSize(bytes, offset + 6)
    const footer = (flags & 0x10) === 0 ? 0 : 10
    offset += 10 + size + footer
  }
  return offset === 0 || offset > bytes.length ? bytes : bytes.subarray(offset)
}

/** 剥掉结尾的 ID3v1（`TAG` + 125 字节）。 */
function stripTrailingId3(bytes: Buffer): Buffer {
  if (bytes.length < 128) return bytes
  return bytes.toString('ascii', bytes.length - 128, bytes.length - 125) === 'TAG'
    ? bytes.subarray(0, bytes.length - 128)
    : bytes
}

function parseMp3Header(header: Buffer): Mp3Format | null {
  if (header.length < 4) return null
  if (header[0] !== 0xff) return null
  const b1 = header[1] ?? 0
  if ((b1 & 0xe0) !== 0xe0) return null
  const versionBits = (b1 >> 3) & 0x3
  const layerBits = (b1 >> 1) & 0x3
  if (versionBits === 1 || layerBits === 0) return null
  const b2 = header[2] ?? 0
  const bitrateIndex = (b2 >> 4) & 0xf
  const sampleRateIndex = (b2 >> 2) & 0x3
  if (bitrateIndex === 0 || bitrateIndex === 15 || sampleRateIndex === 3) return null
  const version: Mp3Format['version'] = versionBits === 3 ? 1 : versionBits === 2 ? 2 : 2.5
  const layer: Mp3Format['layer'] = layerBits === 3 ? 1 : layerBits === 2 ? 2 : 3
  const sampleRate = MP3_SAMPLE_RATES[String(version)]?.[sampleRateIndex]
  if (sampleRate === undefined) return null
  const channelMode = ((header[3] ?? 0) >> 6) & 0x3
  return { version, layer, sampleRate, channelMode }
}

/** 认得的非 PCM / 外语容器：不许掉进 MP3 的同步字嗅探（容器坏 ≠ MP3）。 */
function looksLikeForeignContainer(bytes: Buffer): boolean {
  if (bytes.length < 12) return false
  const head = bytes.toString('ascii', 0, 4)
  if (head === 'RIFF' || head === 'RIFX' || head === 'RF64') {
    return bytes.toString('ascii', 8, 12) === 'WAVE'
  }
  if (head === 'OggS' || head === 'fLaC') return true
  return bytes.toString('ascii', 4, 8) === 'ftyp'
}

/** 码率表（kbps，含 index 0/15 的占位 0）：帧链校验按它算每一帧的真实字节长度。 */
const MP3_BITRATES: Readonly<Record<string, readonly number[]>> = {
  '1-1': [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
  '1-2': [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
  '1-3': [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  '2-1': [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
  '2-2': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
  '2-3': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
  '2.5-1': [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
  '2.5-2': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
  '2.5-3': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
}

/** 一帧的字节长度；认不出 / 自由码率回 null。 */
function mp3FrameBytes(header: Buffer): number | null {
  if (header.length < 4 || header[0] !== 0xff) return null
  const b1 = header[1] ?? 0
  if ((b1 & 0xe0) !== 0xe0) return null
  const versionBits = (b1 >> 3) & 0x3
  const layerBits = (b1 >> 1) & 0x3
  if (versionBits === 1 || layerBits === 0) return null
  const version: Mp3Format['version'] = versionBits === 3 ? 1 : versionBits === 2 ? 2 : 2.5
  const layer: Mp3Format['layer'] = layerBits === 3 ? 1 : layerBits === 2 ? 2 : 3
  const b2 = header[2] ?? 0
  const bitrate = MP3_BITRATES[`${version}-${layer}`]?.[(b2 >> 4) & 0xf]
  const sampleRate = MP3_SAMPLE_RATES[String(version)]?.[(b2 >> 2) & 0x3]
  if (bitrate === undefined || bitrate === 0 || sampleRate === undefined) return null
  const padding = (b2 >> 1) & 0x1
  if (layer === 1) return Math.floor((12 * bitrate * 1000) / sampleRate + padding) * 4
  const coefficient = layer === 3 && version !== 1 ? 72 : 144
  return Math.floor((coefficient * bitrate * 1000) / sampleRate + padding)
}

/** 帧链必须从 0 到末字节正好铺满：首帧对但尾巴被截断的文件不许拼进成品。 */
function mp3FramesExact(frames: Buffer, expected: Mp3Format): boolean {
  let offset = 0
  while (offset < frames.length) {
    if (offset + 4 > frames.length) return false
    const header = frames.subarray(offset, offset + 4)
    const format = parseMp3Header(header)
    if (format === null) return false
    if (format.version !== expected.version || format.layer !== expected.layer
      || format.sampleRate !== expected.sampleRate || format.channelMode !== expected.channelMode) return false
    const length = mp3FrameBytes(header)
    if (length === null || length < 4 || offset + length > frames.length) return false
    offset += length
  }
  return offset === frames.length
}

/**
 * 首帧若是 Xing / Info / VBRI 元数据帧，返回该帧字节数；否则 null。
 *
 * 这些帧只描述**编码器当时那一份文件**的帧数/字节数/时长。拼接后若留着，播放器会把整章
 * 当成「只有首片那么长」：拖动无效，部分播放器还会循环首片。它们必须在拼接前剥掉。
 */
function infoFrameBytes(bytes: Buffer): number | null {
  const format = parseMp3Header(bytes.subarray(0, 4))
  if (format === null) return null
  const length = mp3FrameBytes(bytes.subarray(0, 4))
  if (length === null || length < 4 || bytes.length < length) return null
  // side info 长度由 MPEG 版本与声道模式决定；Xing/Info 紧跟在 side info 之后。
  const sideInfo = format.version === 1
    ? (format.channelMode === 3 ? 17 : 32)
    : (format.channelMode === 3 ? 9 : 17)
  const marker = bytes.toString('ascii', 4 + sideInfo, 4 + sideInfo + 4)
  if (marker === 'Xing' || marker === 'Info') return length
  // VBRI（Fraunhofer）固定在帧头后 32 字节，与 MPEG 版本/声道无关。
  if (bytes.toString('ascii', 4 + 32, 4 + 32 + 4) === 'VBRI') return length
  return null
}

/** 读 MP3：剥 ID3 头尾与首部元数据帧后认首帧，并走完整条帧链（截断帧与半损文件都不收）。 */
function readMp3(bytes: Buffer): Mp3Segment | null {
  if (bytes.length < 4) return null
  if (looksLikeForeignContainer(bytes)) return null
  let frames = stripTrailingId3(stripLeadingId3(bytes))
  for (;;) {
    const info = infoFrameBytes(frames)
    if (info === null) break
    frames = frames.subarray(info)
  }
  const format = parseMp3Header(frames.subarray(0, 4))
  if (format === null) return null
  if (frames.length <= 4) return null
  if (!mp3FramesExact(frames, format)) return null
  return { format, frames }
}

// ── 拼接 ────────────────────────────────────────────────────────────────

function gapMsOf(previous: DramaAudioPart, next: DramaAudioPart): number {
  const before = Number.isFinite(previous.pauseAfterMs) ? Math.max(0, previous.pauseAfterMs) : 0
  const after = Number.isFinite(next.pauseBeforeMs) ? Math.max(0, next.pauseBeforeMs) : 0
  return before + after
}

function failure(code: DramaAudioFailureCode, message: string): DramaAudioFailure {
  return { ok: false, code, message }
}

function sameWavFormat(a: WavFormat, b: WavFormat): boolean {
  return a.channels === b.channels
    && a.sampleRate === b.sampleRate
    && a.bitsPerSample === b.bitsPerSample
    && a.blockAlign === b.blockAlign
}

function sameMp3Format(a: Mp3Format, b: Mp3Format): boolean {
  return a.version === b.version
    && a.layer === b.layer
    && a.sampleRate === b.sampleRate
    && a.channelMode === b.channelMode
}

/**
 * 把逐片音频拼成一个整章文件。**严格先验格式**：任一格式位不一致或编解码混杂都返回结构化
 * 失败，调用方据此把任务落 `failed`，绝不产出半损文件。
 */
export function assembleDramaAudio(parts: readonly DramaAudioPart[]): DramaAudioAssembly {
  if (parts.length === 0) return failure('empty-audio', '没有可拼接的音频片段')
  const parsed = parts.map((part) => {
    const wav = readWav(part.bytes)
    if (wav !== null) return { part, kind: 'wav' as const, wav, mp3: null }
    const mp3 = readMp3(part.bytes)
    if (mp3 !== null) return { part, kind: 'mp3' as const, wav: null, mp3 }
    return { part, kind: 'unknown' as const, wav: null, mp3: null }
  })
  const first = parsed[0]
  if (first === undefined || first.kind === 'unknown') {
    return failure('unsupported-codec', '第一片音频不是可识别的 WAV(PCM) 或 MP3')
  }
  for (let index = 1; index < parsed.length; index += 1) {
    const entry = parsed[index]
    if (entry === undefined || entry.kind === 'unknown') {
      return failure('unsupported-codec', `第 ${index + 1} 片音频不是可识别的 WAV(PCM) 或 MP3`)
    }
    if (entry.kind !== first.kind) {
      return failure(
        'mixed-codecs',
        `第 ${index + 1} 片是 ${entry.kind.toUpperCase()}，全章第一片是 ${first.kind.toUpperCase()}——混编不解码直接拼接`,
      )
    }
  }

  if (first.kind === 'wav') {
    const format = first.wav.format
    const chunks: Buffer[] = []
    for (let index = 0; index < parsed.length; index += 1) {
      const entry = parsed[index]
      if (entry?.wav === null || entry?.wav === undefined) return failure('unsupported-codec', 'WAV 片段缺失')
      if (!sameWavFormat(format, entry.wav.format)) {
        return failure(
          'format-mismatch',
          `第 ${index + 1} 片 WAV 参数与全章不一致（${entry.wav.format.sampleRate}Hz/${entry.wav.format.channels}ch/${entry.wav.format.bitsPerSample}bit）`,
        )
      }
      if (index > 0) {
        const previous = parsed[index - 1]
        if (previous === undefined) break
        const gapMs = gapMsOf(previous.part, entry.part)
        const frames = Math.round((gapMs * format.sampleRate) / 1000)
        const silence = silenceOf(format, Math.max(0, frames) * format.blockAlign)
        if (silence.length > 0) chunks.push(silence)
      }
      chunks.push(entry.wav.data)
    }
    return {
      ok: true,
      bytes: wavBytesOf(format, Buffer.concat(chunks)),
      mediaType: 'audio/wav',
      codec: 'wav',
      warnings: [],
    }
  }

  const format = first.mp3.format
  const chunks: Buffer[] = []
  let omittedGapMs = 0
  for (let index = 0; index < parsed.length; index += 1) {
    const entry = parsed[index]
    if (entry?.mp3 === null || entry?.mp3 === undefined) return failure('unsupported-codec', 'MP3 片段缺失')
    if (!sameMp3Format(format, entry.mp3.format)) {
      return failure(
        'format-mismatch',
        `第 ${index + 1} 片 MP3 的 MPEG 版本/层/采样率/声道与全章不一致（${entry.mp3.format.sampleRate}Hz）`,
      )
    }
    if (index > 0) {
      const previous = parsed[index - 1]
      if (previous !== undefined) omittedGapMs += gapMsOf(previous.part, entry.part)
    }
    chunks.push(entry.mp3.frames)
  }
  return {
    ok: true,
    bytes: Buffer.concat(chunks),
    mediaType: 'audio/mpeg',
    codec: 'mp3',
    warnings: omittedGapMs > 0
      ? [`MP3 拼接不插入编码静音帧：全章片间停顿合计 ${Math.round(omittedGapMs)}ms 已省略`]
      : [],
  }
}

// ── 后台导出任务 ─────────────────────────────────────────────────────────

/** 完成品保留份数（下载键只在最近两份里有效；超出的旧文件随新导出清理）。 */
const MAX_RETAINED_EXPORTS = 2

interface ExportResult {
  file?: string
  bytes?: Buffer
  mediaType: string
  fileName: string
}

interface InternalJob {
  view: TtsDramaExportView
  input: DramaExportStart
  ctrl: AbortController
  tie: HostTie | null
  done: Promise<void>
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/** 取消位读口：`await` 之后 TS 仍按上一次窄化判「恒 false」，经函数读一次真实信号。 */
function isAborted(controller: AbortController): boolean {
  return controller.signal.aborted
}

function cloneView(view: TtsDramaExportView): TtsDramaExportView {
  return { ...view, warnings: [...view.warnings] }
}

/**
 * 整章导出持有者：一次只跑一份（重复提交响抛 `DramaExportBusyError`），
 * `HostTie` 的取消键与 HTTP 取消路由都落到 `cancel`；完成后音频进下载表。
 */
export class DramaExporter {
  private readonly deps: DramaExporterDeps
  private current: InternalJob | null = null
  private readonly unsettled = new Set<Promise<void>>()
  private readonly results = new Map<string, ExportResult>()
  private readonly order: string[] = []
  /** 启动清扫：删掉上次进程留下的旧成品与半写临时文件（只在磁盘模式）。 */
  private readonly initialSweep: Promise<void> | null

  constructor(deps: DramaExporterDeps) {
    this.deps = deps
    this.initialSweep = deps.dir === null ? null : this.sweepDir().catch((e: unknown) => {
      log.warn('导出目录启动清扫失败（旧成品可能滞留，下次启动再试）：', e)
    })
  }

  /** 只留最近 `MAX_RETAINED_EXPORTS` 份成品；`.tmp` 是原子写的半成品，启动时一律清掉。 */
  private async sweepDir(): Promise<void> {
    const dir = this.deps.dir
    if (dir === null) return
    let names: string[]
    try {
      names = await fs.readdir(dir)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return
      throw e
    }
    const files: { file: string; mtimeMs: number }[] = []
    for (const name of names) {
      const file = path.join(dir, name)
      let stat
      try {
        stat = await fs.stat(file)
      } catch (e) {
        log.warn(`导出目录清扫跳过一项（读不出 stat）：${file}`, e)
        continue
      }
      if (!stat.isFile()) continue
      if (name.endsWith('.tmp')) {
        await fs.rm(file, { force: true }).catch((e: unknown) => {
          log.warn(`导出临时文件清理失败：${file}`, e)
        })
        continue
      }
      files.push({ file, mtimeMs: stat.mtimeMs })
    }
    files.sort((a, b) => b.mtimeMs - a.mtimeMs)
    for (const stale of files.slice(MAX_RETAINED_EXPORTS)) {
      await fs.rm(stale.file, { force: true }).catch((e: unknown) => {
        log.warn(`导出目录清理失败（保留该文件）：${stale.file}`, e)
      })
    }
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  /** 启动导出：同步登记宿主任务并返回首帧快照；合成在后台继续。 */
  start(input: DramaExportStart): TtsDramaExportView {
    if (this.current?.view.phase === 'running') throw new DramaExportBusyError()
    const id = this.deps.uuid?.() ?? randomUUID()
    const view: TtsDramaExportView = {
      id,
      bookKey: input.bookKey,
      chapterIndex: input.chapterIndex,
      engineId: input.engineId,
      phase: 'running',
      done: 0,
      total: input.segments.length,
      warnings: [],
      startedAt: this.now(),
    }
    const ctrl = new AbortController()
    const tie = HostTie.open(this.deps.host, {
      kind: 'novel-drama-export',
      label: `整章有声剧导出 · 第 ${input.chapterIndex + 1} 章`,
      onCancel: (reason): void => { this.cancel(reason) },
    })
    const job: InternalJob = {
      view,
      input: { ...input, segments: [...input.segments] },
      ctrl,
      tie,
      done: Promise.resolve(),
    }
    this.current = job
    const done = this.run(job).finally(() => { this.unsettled.delete(done) })
    job.done = done
    this.unsettled.add(done)
    tie?.note(`开始导出：${input.segments.length} 片（${input.engineId}）`)
    return cloneView(view)
  }

  /** 最近一次导出快照；从未导出 → null。 */
  status(): TtsDramaExportView | null {
    return this.current === null ? null : cloneView(this.current.view)
  }

  /** 取消运行中的导出：在途合成经 AbortSignal 立即停，取消后不产下载键。返回是否真取消了一份。 */
  cancel(reason?: string): boolean {
    const job = this.current
    if (job === null || job.view.phase !== 'running') return false
    this.settleCancelled(job, reason ?? '用户取消')
    job.ctrl.abort(new Error('drama-export-cancelled'))
    return true
  }

  /** 下载读口：只认最近两份完成品；未知键 → null（路由发头前落 404）。 */
  async read(key: string): Promise<DramaAudioResource | null> {
    const entry = this.results.get(key)
    if (entry === undefined) return null
    if (entry.file === undefined) {
      return entry.bytes === undefined
        ? null
        : { bytes: entry.bytes, mediaType: entry.mediaType, fileName: entry.fileName }
    }
    try {
      return { bytes: await fs.readFile(entry.file), mediaType: entry.mediaType, fileName: entry.fileName }
    } catch {
      return null
    }
  }

  /** 等全部未收尾导出任务结束（含取消后立刻重开的前任任务；测试、`ReadingService.flush` 与关停路径）。 */
  async flush(): Promise<void> {
    if (this.initialSweep !== null) await this.initialSweep
    while (this.unsettled.size > 0) {
      await Promise.all([...this.unsettled])
    }
  }

  // ── 内部 ──────────────────────────────────────────────────────────────

  private async run(job: InternalJob): Promise<void> {
    try {
      const parts = await this.synthesizeAll(job)
      if (job.ctrl.signal.aborted) {
        this.settleCancelled(job)
        return
      }
      const assembled = assembleDramaAudio(parts)
      if (!assembled.ok) {
        this.fail(job, assembled.code, assembled.message)
        return
      }
      await this.persistResult(job, assembled)
      if (isAborted(job.ctrl)) {
        this.settleCancelled(job)
        return
      }
      job.view.phase = 'done'
      job.view.done = job.view.total
      job.view.finishedAt = this.now()
      job.view.warnings = [...job.view.warnings, ...assembled.warnings]
      job.view.downloadKey = job.view.id
      job.tie?.note(`导出完成：${assembled.bytes.length} 字节（${assembled.codec.toUpperCase()}）`)
      job.tie?.settle({
        status: 'completed',
        detail: `第 ${job.view.chapterIndex + 1} 章 · ${assembled.bytes.length} 字节`,
      })
    } catch (e) {
      if (isAborted(job.ctrl)) {
        this.settleCancelled(job)
      } else {
        this.fail(job, e instanceof DramaExportError ? e.code : 'export-failed', messageOf(e))
        // 一片失败即整章失败：掐掉同批还在念的其它片，别为一份不会落地的导出继续计费。
        job.ctrl.abort(new Error('drama-export-failed'))
      }
    }
  }

  /** 并发 <= 2 逐片合成；取消后在跑的那批因 signal 中止，循环不再领新片。 */
  private async synthesizeAll(job: InternalJob): Promise<DramaAudioPart[]> {
    const segments = job.input.segments
    const total = segments.length
    job.view.total = total
    if (total === 0) throw new DramaExportError('empty-chapter', '本章没有可导出的片段')
    const parts: (DramaAudioPart | undefined)[] = new Array<DramaAudioPart | undefined>(total)
    let cursor = 0
    const worker = async (): Promise<void> => {
      for (;;) {
        if (job.ctrl.signal.aborted) return
        const index = cursor
        cursor += 1
        const segment = segments[index]
        if (segment === undefined) return
        const request: SynthesisRequest = {
          engineId: job.input.engineId,
          text: segment.text,
          rate: job.input.rate ?? 1,
          // 导出要按片插真实静音并重算头：固定向宿主请求 WAV。MP3 没有可移植的静音帧，
          // 且拼接后首片的 Xing/Info 头会继续宣称「整文件只有首片时长」——播放器据此拖不动、循环首片。
          format: 'wav',
          ...(segment.voice === undefined ? {} : { voice: segment.voice }),
          ...(segment.instruction === undefined ? {} : { instruction: segment.instruction }),
          ...(segment.voiceDesignPrompt === undefined ? {} : { voiceDesignPrompt: segment.voiceDesignPrompt }),
          ...(job.input.narratorVoice === undefined ? {} : { fallbackVoice: job.input.narratorVoice }),
          ...(segment.speakerId === undefined ? {} : { speakerId: segment.speakerId }),
        }
        const receipt = await this.deps.synthesize(request, { signal: job.ctrl.signal })
        if (receipt.degraded !== undefined) {
          const warning = `第 ${index + 1} 片降级为旁白音色：${receipt.degraded.reason}`
          job.view.warnings.push(warning)
          job.tie?.note(warning)
        }
        const audio = await this.deps.loadAudio(receipt.key)
        if (audio === null) {
          throw new DramaExportError('audio-missing', `第 ${index + 1} 片音频读不出（缓存键 ${receipt.key}）`)
        }
        parts[index] = {
          bytes: audio.bytes,
          pauseBeforeMs: segment.pauseBeforeMs,
          pauseAfterMs: segment.pauseAfterMs,
        }
        job.view.done += 1
        job.tie?.note(`合成进度 ${job.view.done}/${total}`)
      }
    }
    const concurrency = Math.max(1, Math.min(this.deps.concurrency ?? 2, total))
    await Promise.all(Array.from({ length: concurrency }, worker))
    return parts.filter((part): part is DramaAudioPart => part !== undefined)
  }

  private async persistResult(job: InternalJob, assembled: DramaAudioSuccess): Promise<void> {
    const extension = assembled.codec
    const fileName = `chapter-${job.view.chapterIndex + 1}.${extension}`
    const key = job.view.id
    if (this.deps.dir === null) {
      this.remember(key, { bytes: assembled.bytes, mediaType: assembled.mediaType, fileName })
    } else {
      await fs.mkdir(this.deps.dir, { recursive: true })
      const file = path.join(this.deps.dir, `${key}.${extension}`)
      await (this.deps.writeBytes ?? writeFileAtomicBytes)(file, assembled.bytes)
      this.remember(key, { file, mediaType: assembled.mediaType, fileName })
    }
    job.view.fileName = fileName
    job.view.mediaType = assembled.mediaType
    job.view.byteLength = assembled.bytes.length
  }

  private remember(key: string, result: ExportResult): void {
    this.results.set(key, result)
    this.order.push(key)
    while (this.order.length > MAX_RETAINED_EXPORTS) {
      const old = this.order.shift()
      if (old === undefined) break
      const entry = this.results.get(old)
      this.results.delete(old)
      if (entry?.file !== undefined) {
        void fs.rm(entry.file, { force: true }).catch((e: unknown) => {
          log.warn(`旧导出成品删除失败（保留该文件）：${entry.file}`, e)
        })
      }
    }
  }

  private settleCancelled(job: InternalJob, reason = '导出已取消'): void {
    // 清理与终态分开：取消可能落在「文件已写、快照还没翻 done」的窗口里，那一份完成品也必须收回；
    // 重复调用是幂等的（第二次找不到结果表条目即无操作）。
    this.dropResult(job.view.id)
    if (job.view.phase !== 'running') return
    job.view.phase = 'cancelled'
    job.view.error = reason
    job.view.finishedAt = this.now()
    job.tie?.note(`已取消：${reason}`)
    job.tie?.settle({ status: 'killed', detail: reason })
  }

  /** 从下载表撤掉一份完成品（内存字节直接丢，磁盘文件尽力删除）。 */
  private dropResult(key: string): void {
    const entry = this.results.get(key)
    if (entry === undefined) return
    this.results.delete(key)
    const index = this.order.indexOf(key)
    if (index >= 0) this.order.splice(index, 1)
    if (entry.file !== undefined) {
      void fs.rm(entry.file, { force: true }).catch((e: unknown) => {
        log.warn(`导出成品删除失败（保留该文件）：${entry.file}`, e)
      })
    }
  }

  private fail(job: InternalJob, code: string, message: string): void {
    if (job.view.phase !== 'running') return
    job.view.phase = 'failed'
    job.view.error = message
    job.view.errorCode = code
    job.view.finishedAt = this.now()
    job.tie?.note(`导出失败（${code}）：${message}`)
    job.tie?.settle({ status: 'failed', detail: `${code}: ${message}` })
  }
}