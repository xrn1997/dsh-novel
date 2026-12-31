import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import type { FileHandle } from 'node:fs/promises'
import { assembleDramaAudio } from './drama-audio.js'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { SynthesisRequest, TtsDramaExportView } from '@dsh-novel/shared/wire.js'
import { writeFileAtomicBytes } from '../cache/storage.js'
import { log } from '../http/log.js'
import { DramaExportBusyError, DramaExportError } from './drama-types.js'
import type {
  DramaAudioPart,
  DramaAudioResource,
  DramaAudioSuccess,
  DramaExportStart,
  DramaExporterDeps,
} from './drama-types.js'

export * from './drama-types.js'
export * from './drama-plan.js'
export * from './drama-audio.js'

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
 * HTTP 取消路由落到 `cancel`；完成后音频进下载表。任务不登记宿主 `ctx.jobs`。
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
    this.initialSweep =
      deps.dir === null
        ? null
        : this.sweepDir().catch((e: unknown) => {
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

  /** 启动导出：返回首帧快照；合成在后台继续。 */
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
    const job: InternalJob = {
      view,
      input: { ...input, segments: [...input.segments] },
      ctrl,
      done: Promise.resolve(),
    }
    this.current = job
    const done = this.run(job).finally(() => {
      this.unsettled.delete(done)
    })
    job.done = done
    this.unsettled.add(done)
    return cloneView(view)
  }

  /** 最近一次导出快照；从未导出 → null。 */
  status(): TtsDramaExportView | null {
    return this.current === null ? null : cloneView(this.current.view)
  }

  /** 取消运行中的导出（卸载 / 旧调用方：取消当前那份）：在途合成经 AbortSignal 立即停，取消后不产下载键。
   *  返回是否真取消了一份。 */
  cancel(reason?: string): boolean {
    return this.abortCurrent(this.current, reason ?? '用户取消')
  }

  /** 按任务身份停止：只受理 id 相同的在跑导出——旧窗口的迟到取消不落到后来启动的另一份上。 */
  cancelJob(jobId: string, reason?: string): boolean {
    const job = this.current
    if (job === null || job.view.id !== jobId) return false
    return this.abortCurrent(job, reason ?? '用户取消')
  }

  private abortCurrent(job: InternalJob | null, reason: string): boolean {
    if (job === null || job.view.phase !== 'running') return false
    this.settleCancelled(job, reason)
    job.ctrl.abort(new Error('drama-export-cancelled'))
    return true
  }

  /** 下载读口：只认最近两份完成品；未知键 → null（路由发头前落 404）。
   *  磁盘完成品在这里开句柄并交出可读流，磁盘路径不出模块；内存完成品包成流同形交付。 */
  async read(key: string): Promise<DramaAudioResource | null> {
    const entry = this.results.get(key.trim())
    if (entry === undefined) return null
    if (entry.file === undefined) {
      if (entry.bytes === undefined) return null
      return {
        mediaType: entry.mediaType,
        fileName: entry.fileName,
        bytes: entry.bytes.length,
        stream: Readable.from(entry.bytes),
      }
    }
    let handle: FileHandle
    try {
      handle = await fs.open(entry.file, 'r')
    } catch {
      return null
    }
    let size: number
    try {
      size = (await handle.stat()).size
    } catch {
      await handle.close().catch(() => undefined)
      return null
    }
    return {
      mediaType: entry.mediaType,
      fileName: entry.fileName,
      bytes: size,
      stream: handle.createReadStream(),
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
      if (job.view.phase !== 'running') return
      job.view = { ...job.view, phase: 'done', finishedAt: this.now(), downloadKey: job.view.id }
      job.view.done = job.view.total
      job.view.warnings = [...job.view.warnings, ...assembled.warnings]
    } catch (e) {
      if (isAborted(job.ctrl)) {
        this.settleCancelled(job)
      } else {
        // 一片失败即整章失败：先掐掉同批还在念的其它片（abort 同步可见），再落终态——兄弟 worker 在 await 点
        // 之后看到中止位即收手，不再往已定格的 failed 快照里推 warnings / 累 done。
        job.ctrl.abort(new Error('drama-export-failed'))
        this.fail(job, e instanceof DramaExportError ? e.code : 'export-failed', messageOf(e))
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
        // 失败短路 / 取消后兄弟 worker 可能在 await 点之后才回来：先看中止位再变异终态快照。
        if (isAborted(job.ctrl)) return
        if (receipt.degraded !== undefined) {
          const warning = `第 ${index + 1} 片降级为旁白音色：${receipt.degraded.reason}`
          job.view.warnings.push(warning)
        }
        const audio = await this.deps.loadAudio(receipt.key)
        if (isAborted(job.ctrl)) return
        if (audio === null) {
          throw new DramaExportError('audio-missing', `第 ${index + 1} 片音频读不出（缓存键 ${receipt.key}）`)
        }
        parts[index] = {
          bytes: audio.bytes,
          pauseBeforeMs: segment.pauseBeforeMs,
          pauseAfterMs: segment.pauseAfterMs,
        }
        job.view.done += 1
      }
    }
    const concurrency = Math.max(1, Math.min(this.deps.concurrency ?? 2, total))
    await Promise.all(Array.from({ length: concurrency }, worker))
    return parts.filter((part): part is DramaAudioPart => part !== undefined)
  }

  private async persistResult(job: InternalJob, assembled: DramaAudioSuccess): Promise<void> {
    if (isAborted(job.ctrl)) return
    // 启动清扫删 `.tmp` 半成品：写盘必须先等它走完，别让清扫把刚写的临时文件当成残留删掉。
    if (this.initialSweep !== null) await this.initialSweep
    if (isAborted(job.ctrl)) return
    const extension = assembled.codec
    const fileName = `chapter-${job.view.chapterIndex + 1}.${extension}`
    const key = job.view.id
    if (this.deps.dir === null) {
      if (isAborted(job.ctrl)) return
      this.remember(key, { bytes: assembled.bytes, mediaType: assembled.mediaType, fileName })
    } else {
      await fs.mkdir(this.deps.dir, { recursive: true })
      if (isAborted(job.ctrl)) return
      const file = path.join(this.deps.dir, `${key}.${extension}`)
      await (this.deps.writeBytes ?? writeFileAtomicBytes)(file, assembled.bytes)
      if (isAborted(job.ctrl)) {
        await fs.rm(file, { force: true }).catch(() => undefined)
        return
      }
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
    job.view = { ...job.view, phase: 'cancelled', finishedAt: this.now(), error: reason }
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
    job.view = { ...job.view, phase: 'failed', finishedAt: this.now(), error: message, errorCode: code }
  }
}
