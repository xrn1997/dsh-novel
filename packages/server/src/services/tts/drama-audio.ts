/** 整章有声剧的音频格式门与拼接（WAV/MP3，纯函数）。 */
import type { DramaAudioAssembly, DramaAudioFailure, DramaAudioFailureCode, DramaAudioPart } from './drama-types.js'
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
function writeWavHeader(header: Buffer, format: WavFormat, dataLength: number): void {
  const pad = dataLength % 2
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(36 + dataLength + pad, 4)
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
  header.writeUInt32LE(dataLength, 40)
}

export function wavBytesOf(format: WavFormat, data: Buffer): Buffer {
  const pad = data.length % 2
  const header = Buffer.alloc(44)
  writeWavHeader(header, format, data.length)
  return pad === 0 ? Buffer.concat([header, data]) : Buffer.concat([header, data, Buffer.alloc(1)])
}

/** 分块拼 WAV：只分配一次目标缓冲（不再先 concat 全部数据、再 concat 头，峰值内存省一半以上）。 */
function wavBytesOfChunks(format: WavFormat, chunks: readonly Buffer[]): Buffer {
  let total = 0
  for (const chunk of chunks) total += chunk.length
  const pad = total % 2
  const out = Buffer.allocUnsafe(44 + total + pad)
  writeWavHeader(out, format, total)
  let offset = 44
  for (const chunk of chunks) {
    chunk.copy(out, offset)
    offset += chunk.length
  }
  if (pad === 1) out[44 + total] = 0
  return out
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
    if (
      format.version !== expected.version ||
      format.layer !== expected.layer ||
      format.sampleRate !== expected.sampleRate ||
      format.channelMode !== expected.channelMode
    )
      return false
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
  const sideInfo = format.version === 1 ? (format.channelMode === 3 ? 17 : 32) : format.channelMode === 3 ? 9 : 17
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
  return (
    a.channels === b.channels &&
    a.sampleRate === b.sampleRate &&
    a.bitsPerSample === b.bitsPerSample &&
    a.blockAlign === b.blockAlign
  )
}

function sameMp3Format(a: Mp3Format, b: Mp3Format): boolean {
  return (
    a.version === b.version && a.layer === b.layer && a.sampleRate === b.sampleRate && a.channelMode === b.channelMode
  )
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
      bytes: wavBytesOfChunks(format, chunks),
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
    warnings:
      omittedGapMs > 0 ? [`MP3 拼接不插入编码静音帧：全章片间停顿合计 ${Math.round(omittedGapMs)}ms 已省略`] : [],
  }
}
