import path from 'node:path'
import type { CancelReceipt, DirectorModelCatalog } from '@dsh-novel/shared/wire.js'
import { TtsNotMountedError } from '../http/errors.js'
import type { Shelf } from '../local/shelf.js'
import { BookTtsState } from './book-tts-state.js'
import { ChapterDirectorPlugin } from './director/director-plugin.js'
import type { DirectorLlmClient, DirectorLlmRoute } from './director/llm-bridge.js'
import { DramaExporter } from './drama-export.js'
import { BookGraphStore } from './graph/book-graph-store.js'
import { DEFAULT_PLAN_STORE_CAPACITY, PlanStore } from './plan-store.js'
import { TtsPlan, type TtsPlanDeps } from './tts-plan.js'
import { assertSynthesisRequest, type TtsService } from './tts.js'

interface TtsDomainDeps extends Pick<TtsPlanDeps, 'live' | 'signal' | 'getChapterContent'> {
  shelf: Shelf
  storageDir: string | null
  service: TtsService | null
  directorLlm?: (route: DirectorLlmRoute) => DirectorLlmClient | undefined
  directorModels?: () => Promise<DirectorModelCatalog>
}

/** 听书域持有一套图谱、计划、导演与导出任务。书架只接收迁移和删除两个动作。 */
export class TtsDomain {
  readonly books: TtsPlan
  readonly drama: Pick<DramaExporter, 'status' | 'read'>
  readonly bookChanges: Pick<BookTtsState, 'migrateIdentity' | 'onBooksRemoved'>
  private readonly service: TtsService | null
  private readonly director: ChapterDirectorPlugin
  private readonly state: BookTtsState
  private readonly exporter: DramaExporter
  private readonly directorModelsReader: TtsDomainDeps['directorModels']

  constructor(deps: TtsDomainDeps) {
    const { storageDir, shelf, service, live, signal, getChapterContent } = deps
    this.service = service
    this.directorModelsReader = deps.directorModels
    const planStore = new PlanStore(DEFAULT_PLAN_STORE_CAPACITY, storageDir === null ? {} : { dir: storageDir })
    const graphStore = new BookGraphStore(storageDir)
    this.state = new BookTtsState({ shelf, planStore, graphStore, signal })
    this.bookChanges = this.state
    this.director = new ChapterDirectorPlugin({
      planStore,
      graphStore,
      ...(deps.directorLlm === undefined ? {} : { llm: deps.directorLlm }),
    })
    this.exporter = new DramaExporter({
      dir: storageDir === null ? null : path.join(storageDir, 'drama-export'),
      synthesize: this.synthesize,
      loadAudio: (key) => (service === null ? Promise.resolve(null) : service.readAudio(key)),
    })
    this.drama = this.exporter
    this.books = new TtsPlan({
      live,
      signal,
      getChapterContent,
      tts: service,
      state: this.state,
      director: this.director,
      dramaExporter: this.exporter,
      graphStore,
      planStore,
    })
  }

  readonly synthesize: TtsService['synthesize'] = async (request, opts) => {
    if (this.service === null) {
      assertSynthesisRequest(request)
      throw new TtsNotMountedError()
    }
    return this.service.synthesize(request, opts)
  }

  /** 缺席只影响合成和引擎管理。选角读口可以在没有语音服务时降级。 */
  get speech(): Pick<
    TtsService,
    | 'sourcesView'
    | 'openAudio'
    | 'listEngines'
    | 'importEngines'
    | 'importEnginesFromUrl'
    | 'putEngine'
    | 'removeEngine'
  > {
    if (this.service === null) throw new TtsNotMountedError()
    return this.service
  }

  directorModels(): Promise<DirectorModelCatalog> {
    if (this.directorModelsReader === undefined) {
      return Promise.resolve({ available: false, providers: [], failedProviders: 0 })
    }
    return this.directorModelsReader()
  }

  dramaCancel(jobId?: string): CancelReceipt {
    return { cancelled: jobId === undefined ? this.exporter.cancel() : this.exporter.cancelJob(jobId) }
  }

  /** 先停止导出和导演，再中止在途合成。出站链由组合运行时随后释放。 */
  beginShutdown(): Promise<void> {
    this.exporter.cancel('插件已卸载')
    this.director.dispose()
    this.state.clearCarry()
    return this.service?.dispose() ?? Promise.resolve()
  }

  async flush(): Promise<void> {
    const results = await Promise.allSettled([this.state.flush(), this.exporter.flush(), this.service?.flushEngines()])
    for (const result of results) if (result.status === 'rejected') throw result.reason
  }

  /** 收尾落盘完成才封写口。引擎注册表失败时同样要停掉图谱和计划的后台写。 */
  async disposeStores(): Promise<void> {
    try {
      await this.service?.disposeEngines()
    } finally {
      await this.state.disposeStores()
    }
  }

  settle(): Promise<void> {
    return this.director.settle()
  }
}
