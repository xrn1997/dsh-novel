// ── 公开类型（冻结：HTTP 面 / 工具面 / UI 只准用这套；值形状住 wire.ts，此处 re-export 保旧路径）──
export type {
  SearchHit,
  SearchGroup,
  ChapterEntry,
  BookDetail,
  SearchJobSnapshot,
  ExploreSources,
  ExploreSnapshot,
} from '@dsh-novel/shared/wire.js'
/** 本地资源读口（含流/MIME 的 Node 内部形状）：api 层从本模块取用，不去 localbooks 抄第二处 */
export type { LocalResource } from '../local/localbooks.js'
import { log } from '../http/log.js'
import type { Fetcher } from '../http/fetcher.js'
import type { WebViewRuntime } from '../http/webview.js'
import type { LocalLifecycle } from '../local/local-lifecycle.js'
import type { TtsDomain } from '../tts/tts-domain.js'
import type { SourcesDomain } from './sources-domain.js'
import type { ShelfOps } from './shelf-ops.js'
import type { ReadingDomain } from './reading-domain.js'
import type { SearchDomain } from './search-domain.js'
import {
  loadReadingParts,
  assembleReading,
  enterReadingDir,
  registerDirHandover,
  settleDirHandover,
  type ReadingComposition,
  type ReadingLifecycle,
  type ReadingServiceOptions,
  type ReadingServiceParts,
} from './reading-assembly.js'
export type { ReadingServiceOptions, ReadingServiceParts, ReadingTuning } from './reading-assembly.js'
/** 听书服务类型同住 `tts.ts`；这里只转出类型保住公开 import 路径。 */
export type { TtsService } from '../tts/tts.js'
/** 导入/登录的 outcome 类型与实现同住 `sources-domain.ts`；这里 re-export 保住公开 import 路径。 */
export type { ImportOutcome, LoginOutcome } from './sources-domain.js'
export type { ExportOutcome, ExportPlan } from './export.js'

/** 卸载收尾单项的等待上限：浏览器关停 / 导演排任务卡死不能拖着整个卸载不返回。 */
const SHUTDOWN_SETTLE_MS = 3_000

async function settleWithin(task: Promise<unknown>, what: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      task,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${what}超时（${SHUTDOWN_SETTLE_MS}ms）`))
        }, SHUTDOWN_SETTLE_MS)
        timer.unref()
      }),
    ])
  } catch (e) {
    log.warn(`${what}失败（不影响其它落盘）：`, e)
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * 阅读组合运行时：暴露六个内聚域句柄（sources / shelf / local / reading / search / tts）
 * 与统一生命周期闸门（flush / shutdown）。调用方只按需取用窄接口，不再穿过平铺转发壳。
 */
export class ReadingService {
  readonly sources: SourcesDomain
  readonly shelf: ShelfOps
  readonly local: LocalLifecycle
  readonly reading: ReadingDomain
  readonly search: SearchDomain
  readonly tts: TtsDomain
  private readonly lifecycle: ReadingLifecycle
  private readonly fetcher: Fetcher
  private readonly webview: WebViewRuntime
  /** 同目录交接键（数据根规范路径）；`null` = 直装缝没给数据根，不参与交接。 */
  private readonly handoverKey: string | null
  /** 卸载收尾的幂等 promise：并发 / 重复调用拿同一份。 */
  private closing: Promise<void> | null = null
  /** 创建期挂上的卸载信号摘除口：`shutdown()` 第一件事摘除，监听不活过实例。 */
  private detachAbortListener: (() => void) | null = null

  private constructor(composition: ReadingComposition) {
    this.lifecycle = composition.lifecycle
    this.sources = composition.sources
    this.shelf = composition.shelf
    this.local = composition.local
    this.reading = composition.reading
    this.search = composition.search
    this.tts = composition.tts
    this.fetcher = composition.fetcher
    this.webview = composition.webview
    this.handoverKey = composition.storageDir
  }

  static async create(opts: ReadingServiceOptions): Promise<ReadingService> {
    const { signal } = opts
    const { storageDir, release } = await enterReadingDir(opts.dir, signal)
    try {
      const service = await ReadingService.from(await loadReadingParts(opts, storageDir))
      // 装配前或补数期间收到卸载信号：收尾并拒绝（同目录后来者经交接等旧实例收口）。
      if (signal?.aborted === true) await service.shutdown()
      signal?.throwIfAborted()
      if (signal !== undefined) service.bindShutdownSignal(signal)
      await service.local.backfillChapterCounts(signal)
      signal?.throwIfAborted()
      return service
    } finally {
      release()
    }
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- 装配全程同步；async 是契约：构造失败必须以 rejection 交付，不能同步抛。
  static async from(parts: ReadingServiceParts): Promise<ReadingService> {
    return new ReadingService(assembleReading(parts))
  }

  /** 卸载收尾（可 await、幂等）：先同步置位共享闸并通知各域停止接单，再等在途收尾与落盘。 */
  shutdown(): Promise<void> {
    this.detachAbortListener?.()
    this.detachAbortListener = null
    if (this.closing !== null) return this.closing
    const key = this.handoverKey
    // 先登记并拒绝新任务，再发取消信号。同步的取消监听器也可能重入门面。
    const { promise, resolve, reject }: PromiseWithResolvers<void> = Promise.withResolvers()
    const done = promise.finally(() => settleDirHandover(key, done))
    this.closing = done
    registerDirHandover(key, done)
    this.lifecycle.abort()
    void this.runShutdown().then(resolve, reject)
    return done
  }

  /** 收尾落盘：书架（防抖进度）+ 注册表（合并写）+ 听书状态 / 导出 / 引擎注册表一并等齐。 */
  async flush(): Promise<void> {
    this.fetcher.sourceSession?.flush?.()
    // 任一路写失败都不能让卸载越过仍在迁移的图谱，或提前把目录交给新实例。
    const results = await Promise.allSettled([this.shelf.flush(), this.sources.flushRegistry(), this.tts.flush()])
    for (const result of results) if (result.status === 'rejected') throw result.reason
  }

  private async runShutdown(): Promise<void> {
    this.sources.cancelJobs('插件已卸载')
    this.search.cancelAll('插件已卸载')
    // 先取消导出和在途合成，再释放出站链。收尾等待与其它资源一起带超时。
    const ttsSettled = this.tts.beginShutdown()
    const localSettled = this.local.dispose().catch((e: unknown) => log.error('卸载前本地书写入收尾失败：', e))
    // 在途探针 / 导入走完当前一格并写回。运行器自己的 flush 失败不会在下一次 flush 重报。
    await this.sources.drainJobs().catch((e: unknown) => {
      log.error('卸载前落盘失败（书源任务收尾）：', e)
    })
    // 本地副本和架位是一笔写入，必须在书架最后一次 flush 与封闸之前一起收尾。
    await localSettled
    try {
      await this.flush()
    } catch (e) {
      log.error('卸载前落盘失败：', e)
    }
    // 拒绝新编辑，等齐封闸前已入队的编辑与写入
    await this.sources.disposeRegistry().catch((e: unknown) => {
      log.error('卸载前书源封闸失败：', e)
    })
    await this.shelf.dispose().catch((e: unknown) => log.error('卸载前书架封闸失败：', e))
    await this.tts.disposeStores().catch((e: unknown) => log.error('卸载前朗读引擎注册表封闸失败：', e))
    this.fetcher.dispose?.()
    this.fetcher.sourceSession?.flush?.()
    // 收尾带超时上限地等：卸载不能被挂死的浏览器关停或导演收口无限拖住。
    await Promise.all([
      settleWithin(this.tts.settle(), '卸载时等待章节导演收尾'),
      settleWithin(this.webview.dispose(), '卸载时等待 WebView 释放'),
      settleWithin(ttsSettled, '卸载时等待听书合成收尾'),
    ])
  }

  /** 创建期绑定卸载信号：abort 时同步 `shutdown()`（它第一时间登记交接）；监听由 `shutdown()` 摘除。 */
  private bindShutdownSignal(signal: AbortSignal): void {
    const onAbort = (): void => void this.shutdown().catch((e: unknown) => log.error('卸载收尾失败：', e))
    signal.addEventListener('abort', onAbort, { once: true })
    this.detachAbortListener = () => signal.removeEventListener('abort', onAbort)
  }
}
