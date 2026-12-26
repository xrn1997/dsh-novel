import { Worker } from 'node:worker_threads'
import { rejectBook } from '@dsh-novel/epub/errors.js'
import type { LocalImportWarning } from '@dsh-novel/shared/wire.js'
import { JobRunningError, type SharedRead, waitForRead } from '../jobs/job-holder.js'
import { MAX_DOCUMENT_BYTES, MAX_DOCUMENT_CHAPTERS, type DocumentSpan } from './local-meta.js'

export interface PdfIndex {
  chapters: DocumentSpan[]
  warnings: LocalImportWarning[]
  title: string | null
  author: string | null
}
export type PdfRequest =
  | { kind: 'index'; file: string; output: string; maxPages: number; maxBytes: number }
  | { kind: 'render'; file: string; index: number }
export type PdfResponse =
  | { kind: 'index'; data: PdfIndex }
  | { kind: 'image'; bytes: Uint8Array }
  | { kind: 'error'; message: string }

/** 一座书库至多一个 PDF 工作线程。队列里只放文件名和页号，同一页并发只绘一次。
 *  翻页复用已打开的原件，空闲、超时、卸载均释放整个 WASM 实例。 */
export class PdfPages {
  private worker: Worker | null = null
  private idle: ReturnType<typeof setTimeout> | undefined
  private running: Promise<void> | null = null
  private readonly rendering = new Map<string, SharedRead<Buffer>>()
  private readonly queue = new Map<
    PdfRequest,
    {
      started: boolean
      resolve(value: PdfResponse): void
      reject(reason: unknown): void
    }
  >()
  private closed = false

  async index(file: string, output: string): Promise<PdfIndex> {
    const result = await this.enqueue({
      kind: 'index',
      file,
      output,
      maxPages: MAX_DOCUMENT_CHAPTERS,
      maxBytes: MAX_DOCUMENT_BYTES,
    })
    if (result.kind === 'error') rejectBook(result.message)
    if (result.kind !== 'index') throw new Error('PDF 解析器未返回索引')
    return result.data
  }

  async render(file: string, index: number, signal?: AbortSignal): Promise<Buffer> {
    signal?.throwIfAborted()
    const key = `${file}#${index}`
    const current = this.rendering.get(key)
    if (current) return waitForRead(current, signal)
    const job: PdfRequest = { kind: 'render', file, index }
    const forget = (): void => {
      if (this.rendering.get(key) === flight) this.rendering.delete(key)
    }
    const promise = this.enqueue(job)
      .then((result) => {
        if (result.kind !== 'image') throw new Error('PDF 原版页面无法渲染')
        return Buffer.from(result.bytes.buffer, result.bytes.byteOffset, result.bytes.byteLength)
      })
      .finally(forget)
    const flight: SharedRead<Buffer> = {
      promise,
      waiters: 0,
      abort: (reason) => {
        // 只撤掉未开始的页。已交给工作线程的页继续合并读者，避免重启解析器。
        const task = this.queue.get(job)
        if (!task || task.started) return
        this.queue.delete(job)
        forget()
        task.reject(reason)
      },
    }
    this.rendering.set(key, flight)
    return waitForRead(flight, signal)
  }

  async dispose(): Promise<void> {
    this.closed = true
    await this.stop()
    await this.running
  }

  private async stop(): Promise<void> {
    clearTimeout(this.idle)
    const worker = this.worker
    this.worker = null
    if (worker) await worker.terminate()
  }

  private enqueue(job: PdfRequest): Promise<PdfResponse> {
    if (this.queue.size >= 32) return Promise.reject(new JobRunningError('PDF 任务过多，请稍后重试'))
    clearTimeout(this.idle)
    return new Promise((resolve, reject) => {
      this.queue.set(job, { started: false, resolve, reject })
      this.running ??= Promise.resolve().then(() => this.drain())
    })
  }

  private async drain(): Promise<void> {
    for (const [job, task] of this.queue) {
      task.started = true
      try {
        task.resolve(await this.run(job))
      } catch (error) {
        task.reject(error)
      } finally {
        this.queue.delete(job)
      }
    }
    this.running = null
    if (!this.closed && this.worker) {
      this.worker.unref()
      this.idle = setTimeout(() => void this.stop(), 30_000)
      this.idle.unref()
    }
  }

  private run(job: PdfRequest): Promise<PdfResponse> {
    if (this.closed) throw new Error('PDF 阅读器已关闭')
    // 源码运行时 Node 原生剥离类型，发布包里的独立入口与 lib/index.js 同目录。
    const entry = new URL(import.meta.url.endsWith('.ts') ? './pdf-worker.ts' : './pdf-worker.js', import.meta.url)
    const worker = (this.worker ??= new Worker(entry, { resourceLimits: { maxOldGenerationSizeMb: 256 } }))
    worker.ref()
    return new Promise((resolve, reject) => {
      const clear = (): void => {
        clearTimeout(timer)
        worker.off('message', done)
        worker.off('error', fail)
        worker.off('exit', exit)
      }
      const done = (response: PdfResponse): void => {
        clear()
        resolve(response)
      }
      const fail = (reason: Error): void => {
        clear()
        this.worker = null
        reject(reason)
      }
      const exit = (code: number): void => fail(new Error(`PDF 工作线程提前退出（${code}）`))
      const timer = setTimeout(
        () => {
          clear()
          void this.stop().then(() => resolve({ kind: 'error', message: 'PDF 处理超时，请检查文件' }), reject)
        },
        job.kind === 'index' ? 120_000 : 20_000,
      )
      worker.once('message', done)
      worker.once('error', fail)
      worker.once('exit', exit)
      worker.postMessage(job)
    })
  }
}
