import { decodeBody } from '../http/fetcher.js'
import type { FetchedPage, Fetcher } from '../http/fetcher.js'
import { TRUSTED_EGRESS } from '../http/egress.js'
import { TtsEnginesDegradedError, TtsNotMountedError, redactOutboundError } from '../http/errors.js'
import type { TtsEngineRegistry } from '../tts/tts-engines.js'
import type { AudioResource } from '../tts/tts-cache.js'
import type { TtsService } from '../tts/tts.js'
import type {
  DirectorModelCatalog,
  RemoveReceipt,
  SynthesisReceipt,
  SynthesisRequest,
  TtsEngineImportReceipt,
  TtsEngineInput,
  TtsEnginePublic,
  TtsSourcesView,
} from '@dsh-novel/shared/wire.js'

/** 听书面装配产物：合成服务与引擎注册表成对交付。 */
export interface TtsParts {
  service: TtsService
  engines: TtsEngineRegistry
}

/** 订阅文本的大小上限（5 MiB）：订阅是「应当很小」的读口，超大响应按失败处理而不是吃满内存。 */
const TTS_SUBSCRIPTION_MAX_BYTES = 5 * 1024 * 1024

/** 订阅导入是 trusted 出站：允许比源抓取的 15s 缺省更慢，但仍要有界。 */
const TTS_SUBSCRIPTION_TIMEOUT_MS = 30_000

/** 听书面缺席的落点：503 Unavailable，不影响阅读面。 */
export function requireTtsParts(tts: TtsParts | null): TtsParts {
  if (tts === null) throw new TtsNotMountedError()
  return tts
}

/** 订阅动词的闸：判据只有注册表的 `degradedReason` 一处。 */
export function requireEnginesOf(tts: TtsParts | null): TtsEngineRegistry {
  const { engines } = requireTtsParts(tts)
  const reason = engines.degradedReason
  if (reason !== undefined) throw new TtsEnginesDegradedError(reason)
  return engines
}

export interface TtsAdminDeps {
  tts: TtsParts | null
  directorModels: (() => Promise<DirectorModelCatalog>) | undefined
  fetcher: Fetcher
}

/**
 * 听书面的**读口与引擎管理**：源清单、段合成、音频读口、引擎 CRUD 与订阅导入。
 * 章节计划/选角/整章导出仍在 `reading.ts`（它们与书架、图谱、正文读口耦合），本模块只收
 * 「只需要 tts 部件 + fetcher」的那一层。
 */
export class TtsAdmin {
  private readonly deps: TtsAdminDeps

  constructor(deps: TtsAdminDeps) {
    this.deps = deps
  }

  /** 引擎源清单 + 宿主朗读服务健康（播放器的引擎选择面与管理面同读这一份）。 */
  sourcesView(): Promise<TtsSourcesView> {
    return requireTtsParts(this.deps.tts).service.sourcesView()
  }

  synthesize(p: SynthesisRequest, opts?: { signal?: AbortSignal }): Promise<SynthesisReceipt> {
    return requireTtsParts(this.deps.tts).service.synthesize(p, opts)
  }

  openAudio(key: string): Promise<AudioResource | null> {
    return requireTtsParts(this.deps.tts).service.openAudio(key)
  }

  engineList(): TtsEnginePublic[] {
    return requireEnginesOf(this.deps.tts).list()
  }

  async directorModels(): Promise<DirectorModelCatalog> {
    if (this.deps.directorModels === undefined) {
      return { available: false, providers: [], failedProviders: 0 }
    }
    return this.deps.directorModels()
  }

  engineImport(json: string): Promise<TtsEngineImportReceipt> {
    return requireEnginesOf(this.deps.tts).importJson(json)
  }

  async engineImportFromUrl(url: string): Promise<TtsEngineImportReceipt> {
    const engines = requireEnginesOf(this.deps.tts)
    let page: FetchedPage
    try {
      page = await this.deps.fetcher.fetchPage(url, {
        maxBytes: TTS_SUBSCRIPTION_MAX_BYTES,
        egress: TRUSTED_EGRESS,
        timeoutMs: TTS_SUBSCRIPTION_TIMEOUT_MS,
      })
    } catch (e) {
      throw redactOutboundError(e, url)
    }
    let text: string
    try {
      text = decodeBody(page)
    } catch (e) {
      // 解码失败原话嵌的是**落地地址**（重定向后的那一跳），同样可能带订阅 token
      throw redactOutboundError(e, page.finalUrl)
    }
    return await engines.importJson(text)
  }

  enginePut(id: string, input: TtsEngineInput): Promise<TtsEnginePublic> {
    return requireEnginesOf(this.deps.tts).put(id, input)
  }

  async engineRemove(id: string): Promise<RemoveReceipt> {
    return { removed: await requireEnginesOf(this.deps.tts).remove(id) }
  }
}
