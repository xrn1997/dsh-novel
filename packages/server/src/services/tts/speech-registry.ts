import {
  BROWSER_TTS_ENGINE_ID,
  CORDIS_TTS_ENGINE_ID,
  TTS_RESERVED_ID_PREFIX,
  HOST_TTS_SERVICE_ID,
} from '@dsh-novel/shared/wire.js'
import type { SynthesisRequest, TtsSourceInfo, TtsSourcesView, HostSpeechHealth } from '@dsh-novel/shared/wire.js'
import { BUILTIN_TTS_ENGINES, HttpSpeechEngine, TTS_AUDIO_MAX_BYTES } from './http-engine.js'
import { TtsSynthesisError } from '../http/errors.js'
import { log } from '../http/log.js'
import { abortReasonOf } from './tts-cancel.js'
import { profileOf } from './profile.js'
import { readSpeechEngine } from './speech-services.js'
import { CordisEngine } from './cordis-engine.js'
import type { CastingVoice } from './voice-presets.js'
import type { TtsServiceDeps, TtsSynthesisPlan } from './tts.js'

/** 解析一次得到同一份目录、选角范围与求值器。plan 不出音频，只有缓存未命中才调用 produce。 */
export interface SpeechEngine {
  source: TtsSourceInfo
  scope: string
  castingVoices?: readonly CastingVoice[]
  health?: HostSpeechHealth
  plan(request: SynthesisRequest, limit: number, signal?: AbortSignal): TtsSynthesisPlan | Promise<TtsSynthesisPlan>
}
export type ResolveEngine = (signal?: AbortSignal) => SpeechEngine | Promise<SpeechEngine>

function missing(id: string): never {
  throw new TtsSynthesisError('TTS_ENGINE_MISSING', '朗读引擎不存在：' + id)
}

export class SpeechRegistry {
  private readonly resolvers = new Map<string, ResolveEngine>()
  private readonly http: HttpSpeechEngine
  private readonly deps: TtsServiceDeps
  constructor(deps: TtsServiceDeps) {
    this.deps = deps
    this.http = new HttpSpeechEngine(deps)
    const cordis = new CordisEngine(deps.speechSynthesis ?? (() => undefined))
    this.resolvers.set(CORDIS_TTS_ENGINE_ID, () => cordis.resolve())
    const read = deps.readService
    if (read) this.resolvers.set(HOST_TTS_SERVICE_ID, (signal) => readSpeechEngine(read, signal))
  }
  private async resolve(id: string, signal?: AbortSignal): Promise<SpeechEngine> {
    const resolve = this.resolvers.get(id)
    if (resolve) return resolve(signal)
    const http = id.startsWith(TTS_RESERVED_ID_PREFIX)
      ? BUILTIN_TTS_ENGINES.find((e) => e.id === id)
      : this.deps.engines.get(id)
    return http ? this.http.resolve(http) : missing(id)
  }
  async plan(p: SynthesisRequest, signal?: AbortSignal): Promise<TtsSynthesisPlan> {
    const engine = await this.resolve(p.engineId, signal)
    if (signal?.aborted) throw abortReasonOf(signal)
    return engine.plan(p, TTS_AUDIO_MAX_BYTES, signal)
  }
  private browser(): TtsSourceInfo {
    return { id: BROWSER_TTS_ENGINE_ID, kind: 'browser', profile: profileOf({ kind: 'browser' }) }
  }
  async planningSource(id: string) {
    if (id === BROWSER_TTS_ENGINE_ID) return { scope: id, voices: [], profile: profileOf({ kind: 'browser' }) }
    const engine = await this.resolve(id)
    if (engine.health?.state === 'absent') missing(id)
    if (engine.health?.state === 'not-ready')
      throw new TtsSynthesisError(
        'TTS_ENGINE_UNAVAILABLE',
        `朗读服务未就绪：${id}${engine.health.reason === undefined ? '' : `（${engine.health.reason}）`}`,
      )
    return {
      scope: engine.scope,
      profile: engine.source.profile ?? profileOf({ kind: 'service', voiceCount: 0 }),
      voices: engine.castingVoices ?? engine.source.voices ?? [],
    }
  }
  async sourcesView(): Promise<TtsSourcesView> {
    const view: TtsSourcesView = {
      sources: [
        ...BUILTIN_TTS_ENGINES.map((e) => this.http.resolve(e).source),
        this.browser(),
        ...this.deps.engines.list().map((e) => this.http.resolve(e).source),
      ],
      hostSpeech: { state: 'absent' },
    }
    // 「这一行为什么不在清单里」按源 id 各记一格：清单的承诺仍是「列出的都在此刻可用」，
    // 未就绪的修法随 `sourceHealth` 出去，不折成一句「未检测到」。
    const health: Record<string, HostSpeechHealth> = {}
    const items = await Promise.all(
      [...this.resolvers].map(async ([id, resolve]) => {
        try {
          const engine = await resolve()
          if (id === CORDIS_TTS_ENGINE_ID && engine.health) view.hostSpeech = engine.health
          if (engine.health && engine.health.state !== 'ready') health[id] = engine.health
          if (!engine.health || engine.health.state === 'ready') return engine.source
        } catch (e) {
          if (!(e instanceof TtsSynthesisError && e.code === 'TTS_ENGINE_MISSING'))
            log.warn('朗读源不可用', id, e instanceof Error ? e.message : String(e))
        }
        return undefined
      }),
    )
    for (const item of items) if (item) view.sources.push(item)
    if (Object.keys(health).length > 0) view.sourceHealth = health
    return view
  }
}
