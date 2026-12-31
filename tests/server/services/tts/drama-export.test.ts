import { promises as fs } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  assembleDramaAudio,
  buildVoiceDesignPrompt,
  DramaExportBusyError,
  DramaExporter,
  planDramaSegments,
} from '@dsh-novel/server/services/tts/drama-export.js'
import type { DramaExportStart, DramaSegment } from '@dsh-novel/server/services/tts/drama-export.js'
import type { TtsChapterPlan, TtsPlanFragment } from '@dsh-novel/shared/wire.js'
import { NARRATOR_ENTITY_ID } from '@dsh-novel/server/services/tts/planner/types.js'
import { makeTempDir } from '../../../temp-dir.js'

/**
 * 整章有声剧导出：
 * ① WAV PCM 拼接按片段 `pauseAfterMs + pauseBeforeMs` 插真实零样本帧，并重算 RIFF/data 头；
 * ② 编解码/采样率不一致显式结构化失败，绝不把 MP3 字节硬拼进 WAV；
 * ③ MP3 去 ID3 头尾拼裸 MPEG 帧；
 * ④ `VoiceDesign` 提示词只由 `profile.hasVoiceDesign` 的整章导出构造，且可重现；
 * ⑤ 导出任务遵守不变量 7（降级记告警）与取消路由落到 cancelled。
 */

function wavOf(pcm: readonly number[], opts: { sampleRate?: number; channels?: number; bits?: number } = {}): Buffer {
  const sampleRate = opts.sampleRate ?? 1000
  const channels = opts.channels ?? 1
  const bits = opts.bits ?? 16
  const blockAlign = (channels * bits) / 8
  const data = Buffer.alloc(pcm.length * blockAlign)
  pcm.forEach((sample, index) => {
    if (bits === 8) data.writeUInt8(sample & 0xff, index)
    else data.writeInt16LE(sample, index * blockAlign)
  })
  const header = Buffer.alloc(44)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(36 + data.length, 4)
  header.write('WAVE', 8, 'ascii')
  header.write('fmt ', 12, 'ascii')
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(sampleRate * blockAlign, 28)
  header.writeUInt16LE(blockAlign, 32)
  header.writeUInt16LE(bits, 34)
  header.write('data', 36, 'ascii')
  header.writeUInt32LE(data.length, 40)
  return Buffer.concat([header, data])
}

/** 一个 MPEG1 Layer III 帧（默认 128kbps / 44.1kHz → 417 字节；0x94 是 48kHz → 384 字节）。 */
function mp3Frame(b2 = 0x90, payload = 0x11): Buffer {
  const sampleRateIndex = (b2 >> 2) & 0x3
  const frameBytes = sampleRateIndex === 1 ? 384 : 417
  const frame = Buffer.alloc(frameBytes, payload)
  frame[0] = 0xff
  frame[1] = 0xfb
  frame[2] = b2
  frame[3] = 0x00
  return frame
}

function id3v2(payload = 0x22): Buffer {
  const body = Buffer.from([payload, payload, payload])
  return Buffer.concat([Buffer.from('ID3'), Buffer.from([4, 0, 0, 0, 0, 0, body.length]), body])
}

/** 首帧元数据帧（Xing / Info / VBRI）：MPEG1 stereo 的 side info 为 32，标记落在帧头后 36 字节。 */
function infoFrame(marker: 'Xing' | 'Info' | 'VBRI'): Buffer {
  const frame = mp3Frame(0x90, 0)
  frame.write(marker, 36, 'ascii')
  return frame
}

describe('assembleDramaAudio · WAV PCM 拼接', () => {
  it('片间插入 pauseAfterMs + next.pauseBeforeMs 的真实零样本帧，并重算 RIFF/data 头', () => {
    const result = assembleDramaAudio([
      { bytes: wavOf([1, 2]), pauseBeforeMs: 0, pauseAfterMs: 100 },
      { bytes: wavOf([3, 4]), pauseBeforeMs: 200, pauseAfterMs: 0 },
    ])
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.mediaType).toBe('audio/wav')
    expect(result.codec).toBe('wav')
    // 100 + 200 = 300ms @1000Hz × 2 字节 = 600 字节静音
    const dataLength = 4 + 600 + 4
    expect(result.bytes.length).toBe(44 + dataLength)
    expect(result.bytes.readUInt32LE(4)).toBe(36 + dataLength)
    expect(result.bytes.readUInt32LE(40)).toBe(dataLength)
    expect(result.bytes.readUInt16LE(20), 'PCM').toBe(1)
    expect(result.bytes.readUInt16LE(22)).toBe(1)
    expect(result.bytes.readUInt32LE(24)).toBe(1000)
    expect(result.bytes.readUInt16LE(34)).toBe(16)
    const samples = [...result.bytes.subarray(44, 44 + dataLength)]
    expect(samples.slice(0, 4)).toEqual([1, 0, 2, 0])
    expect(samples.slice(4, dataLength - 4).every((byte) => byte === 0)).toBe(true)
    expect(samples.slice(dataLength - 4)).toEqual([3, 0, 4, 0])
  })

  it('8-bit 无符号 PCM 的片间静音填 0x80（零电平），填 0x00 会把停顿变成爆音', () => {
    const result = assembleDramaAudio([
      { bytes: wavOf([0x80], { bits: 8 }), pauseBeforeMs: 0, pauseAfterMs: 100 },
      { bytes: wavOf([0x80], { bits: 8 }), pauseBeforeMs: 0, pauseAfterMs: 0 },
    ])
    expect(result.ok).toBe(true)
    if (!result.ok) return
    // 44 字节头 + 1 字节首片 + 100ms@1000Hz（8-bit mono → 1 字节/帧）+ 1 字节尾片
    const dataLength = result.bytes.readUInt32LE(40)
    expect(dataLength).toBe(1 + 100 + 1)
    const gap = result.bytes.subarray(44 + 1, 44 + 1 + 100)
    expect([...gap]).toEqual(new Array<number>(100).fill(0x80))
  })

  it('病态 WAV 头 sampleRate × blockAlign 溢出 → unsupported-codec（不抛 RangeError）', () => {
    const poisoned = wavOf([1, 2])
    poisoned.writeUInt32LE(0xffff_ffff, 24)
    poisoned.writeUInt32LE(0, 28)
    const result = assembleDramaAudio([{ bytes: poisoned, pauseBeforeMs: 0, pauseAfterMs: 0 }])
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('unsupported-codec')
  })

  it('采样率 / 声道 / 位深任一不一致 → format-mismatch（不产半损文件）', () => {
    for (const bad of [wavOf([5], { sampleRate: 2000 }), wavOf([5], { channels: 2 }), wavOf([5], { bits: 8 })]) {
      const result = assembleDramaAudio([
        { bytes: wavOf([1]), pauseBeforeMs: 0, pauseAfterMs: 0 },
        { bytes: bad, pauseBeforeMs: 0, pauseAfterMs: 0 },
      ])
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.code).toBe('format-mismatch')
    }
  })

  it('保留 8 位 PCM 的统一头；空片段列表 → empty-audio', () => {
    const eight = assembleDramaAudio([{ bytes: wavOf([1, 2, 3], { bits: 8 }), pauseBeforeMs: 0, pauseAfterMs: 0 }])
    expect(eight.ok).toBe(true)
    if (eight.ok) expect(eight.bytes.readUInt16LE(34)).toBe(8)

    const empty = assembleDramaAudio([])
    expect(empty.ok).toBe(false)
    if (!empty.ok) expect(empty.code).toBe('empty-audio')
  })
})

describe('assembleDramaAudio · MP3 去 ID3 拼接', () => {
  it('各片 ID3v2 头与 ID3v1 尾都剥掉，只拼裸 MPEG 帧；静音间隔按告警省略', () => {
    const first = Buffer.concat([id3v2(), mp3Frame(), Buffer.concat([Buffer.from('TAG'), Buffer.alloc(125, 0x41)])])
    const second = Buffer.concat([id3v2(), mp3Frame(0x90, 0x33)])
    const result = assembleDramaAudio([
      { bytes: first, pauseBeforeMs: 0, pauseAfterMs: 250 },
      { bytes: second, pauseBeforeMs: 250, pauseAfterMs: 0 },
    ])
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.mediaType).toBe('audio/mpeg')
    expect(result.codec).toBe('mp3')
    expect(result.bytes).toEqual(Buffer.concat([mp3Frame(), mp3Frame(0x90, 0x33)]))
    expect(result.warnings.length, 'MP3 帧间静音被省略要留痕').toBe(1)
  })

  it('首帧 Xing / Info / VBRI 元数据帧剥掉：不把「整文件只有首片时长」的假头拼进整章', () => {
    const audio1 = mp3Frame(0x90, 0x22)
    const audio2 = mp3Frame(0x90, 0x33)
    const result = assembleDramaAudio([
      { bytes: Buffer.concat([infoFrame('Xing'), audio1]), pauseBeforeMs: 0, pauseAfterMs: 0 },
      { bytes: Buffer.concat([infoFrame('Info'), audio2]), pauseBeforeMs: 0, pauseAfterMs: 0 },
    ])
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.bytes).toEqual(Buffer.concat([audio1, audio2]))
    expect(result.bytes.includes(Buffer.from('Xing'))).toBe(false)
    expect(result.bytes.includes(Buffer.from('Info'))).toBe(false)

    const vbri = assembleDramaAudio([
      { bytes: Buffer.concat([infoFrame('VBRI'), mp3Frame(0x90, 0x44)]), pauseBeforeMs: 0, pauseAfterMs: 0 },
    ])
    expect(vbri.ok).toBe(true)
    if (vbri.ok) expect(vbri.bytes).toEqual(mp3Frame(0x90, 0x44))
  })

  it('采样率 / 声道模式不一致 → format-mismatch', () => {
    const badRate = assembleDramaAudio([
      { bytes: mp3Frame(), pauseBeforeMs: 0, pauseAfterMs: 0 },
      { bytes: mp3Frame(0x94), pauseBeforeMs: 0, pauseAfterMs: 0 }, // 48kHz
    ])
    expect(badRate.ok).toBe(false)
    if (!badRate.ok) expect(badRate.code).toBe('format-mismatch')

    const mono = mp3Frame()
    mono[3] = 0xc0 // mono
    const badChannel = assembleDramaAudio([
      { bytes: mp3Frame(), pauseBeforeMs: 0, pauseAfterMs: 0 },
      { bytes: mono, pauseBeforeMs: 0, pauseAfterMs: 0 },
    ])
    expect(badChannel.ok).toBe(false)
    if (!badChannel.ok) expect(badChannel.code).toBe('format-mismatch')
  })

  it('WAV 与 MP3 混杂 → mixed-codecs；认不出的字节 → unsupported-codec', () => {
    const mixed = assembleDramaAudio([
      { bytes: wavOf([1]), pauseBeforeMs: 0, pauseAfterMs: 0 },
      { bytes: mp3Frame(), pauseBeforeMs: 0, pauseAfterMs: 0 },
    ])
    expect(mixed.ok).toBe(false)
    if (!mixed.ok) expect(mixed.code).toBe('mixed-codecs')

    const unknown = assembleDramaAudio([{ bytes: Buffer.from('not audio at all'), pauseBeforeMs: 0, pauseAfterMs: 0 }])
    expect(unknown.ok).toBe(false)
    if (!unknown.ok) expect(unknown.code).toBe('unsupported-codec')
  })

  it('MP3 帧链被截断 → unsupported-codec：首帧对也不许把半损文件拼进成品', () => {
    const truncated = mp3Frame().subarray(0, 100)
    const result = assembleDramaAudio([{ bytes: truncated, pauseBeforeMs: 0, pauseAfterMs: 0 }])
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('unsupported-codec')
  })

  it('RIFF 容器但不是 PCM（μ-law）→ unsupported-codec：内部 MPEG 同步字不许冒充 MP3', () => {
    const ulaw = Buffer.alloc(256)
    ulaw.write('RIFF', 0, 'ascii')
    ulaw.writeUInt32LE(248, 4)
    ulaw.write('WAVE', 8, 'ascii')
    ulaw.write('fmt ', 12, 'ascii')
    ulaw.writeUInt32LE(16, 16)
    ulaw.writeUInt16LE(7, 20) // μ-law，不是 PCM
    ulaw.writeUInt16LE(1, 22)
    ulaw.writeUInt32LE(8000, 24)
    ulaw.write('data', 32, 'ascii')
    ulaw.writeUInt32LE(200, 36)
    mp3Frame().copy(ulaw, 67) // 伪装成 MP3 的同步字
    const result = assembleDramaAudio([{ bytes: ulaw, pauseBeforeMs: 0, pauseAfterMs: 0 }])
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('unsupported-codec')
  })

  it('MPEG 头只出现在文件中部 → unsupported-codec（只认文件头，不扫内部字节）', () => {
    const junk = Buffer.alloc(128, 0x42)
    mp3Frame().copy(junk, 20)
    const result = assembleDramaAudio([{ bytes: junk, pauseBeforeMs: 0, pauseAfterMs: 0 }])
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('unsupported-codec')
  })
})

describe('buildVoiceDesignPrompt · 稳定的角色声线提示词', () => {
  it('性别 / 年龄 / 角色层级 / 书名基调都进提示词，重复调用恒等', () => {
    const entity = {
      speakerId: 'global:林远',
      displayName: '林远',
      genderScore: -1,
      ageHint: 'adult' as const,
      roleTier: 'main' as const,
    }
    const prompt = buildVoiceDesignPrompt(entity, 'epic')
    expect(prompt).toContain('male')
    expect(prompt).toContain('adult')
    expect(prompt).toContain('leading character')
    expect(prompt.toLowerCase()).toContain('epic')
    expect(buildVoiceDesignPrompt(entity, 'epic')).toBe(prompt)
    expect(buildVoiceDesignPrompt({ ...entity, genderScore: 1, ageHint: 'child', roleTier: 'extra' }, 'warm')).not.toBe(
      prompt,
    )
  })

  it('旁白有自己的稳定提示词：不把旁白说成某个角色', () => {
    const narrator = buildVoiceDesignPrompt(
      {
        speakerId: NARRATOR_ENTITY_ID,
        displayName: 'narrator',
        genderScore: 0,
        ageHint: 'unknown',
        roleTier: 'supporting',
      },
      'suspense',
    )
    expect(narrator.toLowerCase()).toContain('narration')
    expect(narrator.toLowerCase()).toContain('suspense')
    expect(narrator.toLowerCase()).not.toContain('leading character')
  })
})

describe('planDramaSegments · VoiceDesign 只在整章导出构造', () => {
  function fragmentOf(over: Partial<TtsPlanFragment> = {}): TtsPlanFragment {
    return {
      id: 'ch0:p0:f0',
      paragraphIndex: 0,
      fragmentIndex: 0,
      charStart: 0,
      charEnd: 4,
      text: '你来了。',
      kind: 'dialogue',
      speakerId: 'global:林远',
      speakerName: '林远',
      voiceId: '白桦',
      emotionTag: 'angry',
      instruction: 'angry',
      pauseBeforeMs: 10,
      pauseAfterMs: 20,
      confidence: 1,
      ...over,
    }
  }
  const narratorFragment = fragmentOf({
    id: 'ch0:p1:f0',
    paragraphIndex: 1,
    kind: 'narration',
    speakerId: NARRATOR_ENTITY_ID,
    speakerName: 'narrator',
    text: '风起了。',
  })
  delete narratorFragment.voiceId
  delete narratorFragment.instruction
  const plan: TtsChapterPlan = {
    planKey: 'k',
    planVersion: 1,
    bookKey: 'b',
    identityKey: null,
    chapterIndex: 0,
    effectiveTier: 'T1',
    mode: 'multi',
    profileFingerprint: 'fp',
    fragments: [fragmentOf(), narratorFragment, fragmentOf({ id: 'ch0:p2:f0', text: '   ' })],
    castSummary: [],
    generatedAt: 1,
  }
  const entities = {
    'global:林远': {
      speakerId: 'global:林远',
      displayName: '林远',
      genderScore: -1,
      ageHint: 'adult' as const,
      roleTier: 'main' as const,
    },
  }

  it('VoiceDesign 引擎：每片带角色提示词、不下发稳定音色；空文本片被跳过', () => {
    const segments = planDramaSegments(plan, {
      hasVoiceDesign: true,
      entities,
      tone: 'epic',
      narratorVoice: '冰糖',
    })
    expect(segments).toHaveLength(2)
    expect(segments[0]?.voiceDesignPrompt).toContain('male')
    expect(segments[0]?.voice).toBeUndefined()
    expect(segments[1]?.voiceDesignPrompt?.toLowerCase()).toContain('narration')
    expect(segments.every((segment) => segment.voice === undefined)).toBe(true)
  })

  it('非 VoiceDesign 引擎：沿用计划里的音色与指令，绝不生成提示词', () => {
    const segments = planDramaSegments(plan, {
      hasVoiceDesign: false,
      entities,
      tone: 'epic',
      narratorVoice: '冰糖',
    })
    expect(segments[0]).toMatchObject({ voice: '白桦', instruction: 'angry', pauseBeforeMs: 10 })
    expect(segments[0]?.voiceDesignPrompt).toBeUndefined()
    expect(segments[1]?.voice, '旁白兜底音色').toBe('冰糖')
  })
})

describe('DramaExporter · 生命周期与不变量 7', () => {
  function segment(index: number, over: Partial<DramaSegment> = {}): DramaSegment {
    return {
      fragmentId: `ch0:p${index}:f0`,
      paragraphIndex: index,
      text: `第${index + 1}句。`,
      voice: '白桦',
      pauseBeforeMs: 0,
      pauseAfterMs: 0,
      ...over,
    }
  }

  interface ExporterOptions {
    audio?: (index: number) => Buffer
    degraded?: readonly number[]
    pending?: boolean
    errorAt?: number
    onSynth?: (index: number) => void
  }

  function exporterOf(segments: readonly DramaSegment[], opts: ExporterOptions = {}) {
    const calls: number[] = []
    const exporter = new DramaExporter({
      dir: null,
      uuid: () => 'export-1',
      now: () => 1000,
      synthesize: async (request, synthOpts) => {
        const index = Number(/第(\d+)句/.exec(request.text)?.[1] ?? '1') - 1
        calls.push(index)
        opts.onSynth?.(index)
        if (opts.errorAt === index) throw new Error('上游失败')
        if (opts.pending === true) {
          await new Promise<void>((_resolve, reject) => {
            const signal = synthOpts?.signal
            if (signal?.aborted === true) {
              reject(new Error('aborted'))
              return
            }
            signal?.addEventListener(
              'abort',
              () => {
                reject(new Error('aborted'))
              },
              { once: true },
            )
          })
        }
        return {
          key: `audio-${index}`,
          playbackRate: 1,
          ...(opts.degraded?.includes(index)
            ? { degraded: { reason: 'voice rejected', fellBackToNarrator: true } }
            : {}),
        }
      },
      loadAudio: async (key) => {
        const index = Number(key.replace('audio-', ''))
        return { bytes: opts.audio?.(index) ?? wavOf([index + 1]), mediaType: 'audio/wav' }
      },
    })
    const start: DramaExportStart = {
      bookKey: 'book',
      chapterIndex: 0,
      engineId: 'cordis:speechSynthesis',
      narratorVoice: '冰糖',
      segments,
    }
    return { exporter, start, calls }
  }

  it('按片合成并在完成后给出可下载音频；降级回执写进导出告警', async () => {
    const { exporter, start } = exporterOf([segment(0), segment(1)], { degraded: [1] })
    const view = exporter.start(start)
    expect(view.phase).toBe('running')
    await exporter.flush()
    const done = exporter.status()
    expect(done?.phase).toBe('done')
    expect(done?.done).toBe(2)
    expect(done?.total).toBe(2)
    expect(done?.warnings.some((warning) => warning.includes('降级'))).toBe(true)
    const audio = await exporter.read(done?.downloadKey ?? '')
    expect(audio?.mediaType).toBe('audio/wav')
    const chunks: Buffer[] = []
    if (audio !== null) for await (const chunk of audio.stream) chunks.push(Buffer.from(chunk as Uint8Array))
    const bytes = Buffer.concat(chunks)
    expect(bytes.subarray(0, 4).toString('ascii')).toBe('RIFF')
    expect(await exporter.read('missing')).toBeNull()
  })

  it('运行中重复提交 → DramaExportBusyError；插件取消落到 cancelled', async () => {
    const { exporter, start } = exporterOf([segment(0)], { pending: true })
    exporter.start(start)
    expect(() => exporter.start(start)).toThrow(DramaExportBusyError)
    expect(exporter.cancel('测试取消')).toBe(true)
    await exporter.flush()
    expect(exporter.status()?.phase).toBe('cancelled')
    expect(exporter.status()?.downloadKey, '取消不产出下载键').toBeUndefined()
    expect(exporter.cancel()).toBe(false)
  })

  it('按任务身份停止：A 完成后启动 B，A 的迟到取消被拒，B 照常完成并产下载', async () => {
    let run = 0
    let markSecond: () => void = () => {}
    const secondStarted = new Promise<void>((res) => {
      markSecond = res
    })
    let releaseSecond: () => void = () => {}
    const secondGate = new Promise<void>((res) => {
      releaseSecond = res
    })
    const exporter = new DramaExporter({
      dir: null,
      uuid: () => `export-${++run}`,
      synthesize: async () => {
        if (run === 2) {
          markSecond()
          await secondGate
        }
        return { key: `k-${run}`, playbackRate: 1 }
      },
      loadAudio: async () => ({ bytes: wavOf([1]), mediaType: 'audio/wav' }),
    })
    const start = { bookKey: 'book', chapterIndex: 0, engineId: 'e', segments: [segment(0)] }
    exporter.start(start) // A = export-1
    await exporter.flush()
    expect(exporter.status()).toMatchObject({ id: 'export-1', phase: 'done' })
    exporter.start(start) // B = export-2：A 已完成，槽已让出
    await secondStarted
    expect(exporter.cancelJob('export-1', '旧窗口的迟到取消')).toBe(false) // 身份对不上：不停 B
    expect(exporter.status()).toMatchObject({ id: 'export-2', phase: 'running' })
    releaseSecond()
    await exporter.flush()
    expect(exporter.status()).toMatchObject({ id: 'export-2', phase: 'done', downloadKey: 'export-2' })
    expect(await exporter.read('export-2')).not.toBeNull() // B 仍能下载
    expect(exporter.cancelJob('export-2')).toBe(false) // 已完成的任务不可再取消（幂等 no-op）
  })

  it('取消后不再为剩余片段发合成请求', async () => {
    const segments = [segment(0), segment(1), segment(2)]
    let synthCalls = 0
    const exporter = new DramaExporter({
      dir: null,
      uuid: () => 'export-cancel',
      concurrency: 1,
      synthesize: async (request) => {
        synthCalls += 1
        const index = Number(/第(\d+)句/.exec(request.text)?.[1] ?? '1') - 1
        if (index === 0) {
          exporter.cancel('用户取消')
          throw new Error('aborted')
        }
        return { key: `audio-${index}`, playbackRate: 1 }
      },
      loadAudio: async () => ({ bytes: wavOf([1]), mediaType: 'audio/wav' }),
    })
    exporter.start({ bookKey: 'book', chapterIndex: 0, engineId: 'e', segments })
    await exporter.flush()
    expect(exporter.status()?.phase).toBe('cancelled')
    expect(exporter.status()?.downloadKey, '取消不产出下载键').toBeUndefined()
    expect(synthCalls).toBe(1)
  })

  it('取消落在结果写盘窗口内：不留下可下载的完成品', async () => {
    const dir = await makeTempDir('novel-drama-cancel-')
    const holder: { exporter: DramaExporter | null } = { exporter: null }
    const exporter = new DramaExporter({
      dir,
      uuid: () => 'export-cancel-write',
      synthesize: async () => ({ key: 'audio-0', playbackRate: 1 }),
      loadAudio: async () => ({ bytes: wavOf([1]), mediaType: 'audio/wav' }),
      writeBytes: async () => {
        holder.exporter?.cancel('用户取消')
      },
    })
    holder.exporter = exporter
    exporter.start({ bookKey: 'book', chapterIndex: 0, engineId: 'e', segments: [segment(0)] })
    await exporter.flush()
    expect(exporter.status()?.phase).toBe('cancelled')
    expect(await exporter.read('export-cancel-write')).toBeNull()
  })

  it('混编音频 → failed 带结构化错误码，不产出下载键', async () => {
    const { exporter, start } = exporterOf([segment(0), segment(1)], {
      audio: (index) => (index === 0 ? wavOf([1]) : mp3Frame()),
    })
    exporter.start(start)
    await exporter.flush()
    const status = exporter.status()
    expect(status?.phase).toBe('failed')
    expect(status?.errorCode).toBe('mixed-codecs')
    expect(status?.downloadKey).toBeUndefined()
  })

  it('合成抛错 → failed 且不产出下载键', async () => {
    const { exporter, start } = exporterOf([segment(0)], { errorAt: 0 })
    exporter.start(start)
    await exporter.flush()
    const status = exporter.status()
    expect(status?.phase).toBe('failed')
    expect(status?.error).toContain('上游失败')
    expect(status?.downloadKey, '失败不产出下载键').toBeUndefined()
  })

  it('旁白片不携 speakerId（不误用 fragmentId 触发多声）且 cancel 后重开 flush 等到前序结束', async () => {
    const seenSpeakerIds: Array<string | undefined> = []
    const firstGate: { release: () => void } = { release: () => undefined }
    let run = 0
    const exporter = new DramaExporter({
      dir: null,
      uuid: () => `export-${++run}`,
      synthesize: async (req) => {
        seenSpeakerIds.push(req.speakerId)
        if (run === 1) {
          await new Promise<void>((resolve) => {
            firstGate.release = resolve
          })
          throw new Error('aborted')
        }
        return { key: `k-${run}`, playbackRate: 1 }
      },
      loadAudio: async () => ({ bytes: wavOf([1]), mediaType: 'audio/wav' }),
    })

    const narrationOnly = {
      planKey: 'k-nar',
      planVersion: 1,
      bookKey: 'b',
      identityKey: null,
      chapterIndex: 0,
      effectiveTier: 'T1' as const,
      mode: 'multi' as const,
      profileFingerprint: 'fp',
      fragments: [
        {
          id: 'ch0:p0:f0',
          paragraphIndex: 0,
          fragmentIndex: 0,
          charStart: 0,
          charEnd: 4,
          text: '风起了。',
          kind: 'narration' as const,
          speakerId: NARRATOR_ENTITY_ID,
          speakerName: 'narrator',
          emotionTag: 'neutral' as const,
          pauseBeforeMs: 0,
          pauseAfterMs: 0,
          confidence: 1,
        },
      ],
      castSummary: [],
      generatedAt: 1,
    }
    const segs = planDramaSegments(narrationOnly, {
      hasVoiceDesign: false,
      entities: {},
      tone: 'warm',
      narratorVoice: '冰糖',
    })
    expect(segs[0]?.speakerId).toBeUndefined()

    exporter.start({ bookKey: 'b', chapterIndex: 0, engineId: 'e', segments: segs })
    await Promise.resolve()
    exporter.cancel('切章')
    exporter.start({ bookKey: 'b', chapterIndex: 0, engineId: 'e', segments: segs })
    let flushed = false
    const wait = exporter.flush().then(() => {
      flushed = true
    })
    await Promise.resolve()
    expect(flushed).toBe(false)
    firstGate.release()
    await wait
    expect(flushed).toBe(true)
    expect(seenSpeakerIds).toEqual([undefined, undefined])
  })
})

describe('DramaExporter · 启动清扫', () => {
  it('只留最近两份成品，旧的与半写 .tmp 一并清掉（重启后不再永久滞留）', async () => {
    const dir = await makeTempDir('novel-drama-sweep-')
    const writeAt = async (name: string, ageMs: number): Promise<void> => {
      const file = path.join(dir, name)
      await fs.writeFile(file, 'x')
      const when = new Date(Date.now() - ageMs)
      await fs.utimes(file, when, when)
    }
    await writeAt('a.wav', 3000)
    await writeAt('b.wav', 2000)
    await writeAt('c.wav', 1000)
    await writeAt('d.tmp', 0)

    const exporter = new DramaExporter({
      dir,
      synthesize: async () => {
        throw new Error('unused')
      },
      loadAudio: async () => null,
    })
    await exporter.flush()

    expect((await fs.readdir(dir)).sort()).toEqual(['b.wav', 'c.wav'])
  })
})
