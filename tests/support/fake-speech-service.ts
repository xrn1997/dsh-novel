import type {
  SpeechAudio,
  SpeechCapabilities,
  SpeechProviderCapabilities,
  SpeechProviderId,
  SpeechRequest,
  SpeechSynthesisService,
} from 'dsh-xiaomi-tts/host-api'
import type { TtsSourceProfile, TtsVoice } from '@dsh-novel/shared/wire.js'
import type { ServiceReader } from '@dsh-novel/server/services/tts/speech-services.js'

/** 旧测试里沿用的归一朗读服务形状（只在本文件内部桥接到宿主契约）。 */
export interface LegacySpeech {
  ready: boolean
  unavailableReason?: string
  voices?: TtsVoice[]
  profile?: TtsSourceProfile
  provider?: string
  model?: string
  synthesize(
    req: {
      text: string
      voice?: string
      rate?: number
      instruction?: string
      voiceDesignPrompt?: string
      format?: 'wav' | 'mp3'
    },
    opts?: { signal?: AbortSignal },
  ): Promise<{ data: Buffer; contentType?: string; appliedRate: number }>
}

interface LegacyRequest {
  text: string
  voice?: string
  rate?: number
  instruction?: string
  voiceDesignPrompt?: string
  format?: 'wav' | 'mp3'
}

function legacyRequestOf(req: SpeechRequest): LegacyRequest {
  return {
    text: req.text,
    ...(req.voice === undefined ? {} : { voice: req.voice }),
    ...(req.voiceRate === undefined ? {} : { rate: req.voiceRate }),
    ...(req.speechInstruction === undefined ? {} : { instruction: req.speechInstruction }),
    ...(req.voiceDesignPrompt === undefined ? {} : { voiceDesignPrompt: req.voiceDesignPrompt }),
    ...(req.format === 'wav' || req.format === 'mp3' ? { format: req.format } : {}),
  }
}

/** 把简化替身包成宿主的 `speechSynthesis` 服务面：能力位由 profile/voices/ready 派生。 */
export function fakeHostSpeechService(input: {
  ready: boolean
  unavailableReason?: string
  voices?: TtsVoice[]
  profile?: TtsSourceProfile
  provider?: string
  model?: string
  synthesize(req: SpeechRequest, opts: { signal?: AbortSignal }): Promise<{ data: Buffer; contentType?: string }>
}): SpeechSynthesisService {
  const providerId = (input.provider ?? 'mock-provider') as SpeechProviderId
  const modelId = input.model ?? 'mock-model'
  const voices = input.voices ?? []
  const profile = input.profile
  const modelVoices = voices.map((voice) => ({
    id: voice.id,
    name: voice.name,
    ...(voice.language === undefined ? {} : { language: voice.language }),
    ...(voice.gender === undefined ? {} : { gender: voice.gender }),
    ...(voice.ageGroup === undefined ? {} : { ageGroup: voice.ageGroup }),
  }))
  const instructions =
    profile?.instructionKind === 'enum' ? (profile.instructionEnumIds ?? []).map((id) => ({ id, name: id })) : undefined
  const speechInstruction = profile === undefined ? true : profile.instructionKind === 'none' ? false : true
  const provider: SpeechProviderCapabilities = {
    id: providerId,
    configured: input.ready,
    ready: input.ready,
    ...(input.unavailableReason === undefined ? {} : { unavailableReason: input.unavailableReason }),
    selectedModel: modelId,
    selectedVoice: voices[0]?.id ?? '',
    maxTextLength: 1000,
    models: [
      {
        id: modelId,
        voices: modelVoices,
        customVoice: true,
        voiceDesign: profile === undefined ? true : profile.hasVoiceDesign,
        speechInstruction,
        audioTags: profile?.hasAudioTags === true,
        voiceRate: profile === undefined ? true : profile.hasServerRate,
        streaming: true,
        duplex: false,
      },
    ],
  }
  const caps: SpeechCapabilities = {
    provider: providerId,
    formats: ['wav', 'mp3'],
    providers: [provider],
    ...(instructions === undefined
      ? {}
      : {
          engine: {
            provider: providerId,
            revision: 1,
            name: 'mock',
            ready: input.ready,
            formats: ['wav', 'mp3'],
            maxTextLength: 1000,
            streaming: false,
            selection: { model: modelId, voice: voices[0]?.id ?? '' },
            models: [{ id: modelId, name: modelId, voices: modelVoices, instructions }],
          },
        }),
  }
  const service: Partial<SpeechSynthesisService> = {
    capabilities: () => caps,
    synthesize: async (request: SpeechRequest): Promise<SpeechAudio> => {
      const out = await input.synthesize(request, {
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      })
      return {
        data: out.data,
        text: request.text,
        provider: providerId,
        format: request.format ?? 'wav',
        contentType: out.contentType ?? '',
      }
    },
  }
  return service as SpeechSynthesisService
}

/** `TtsServiceDeps.readService` 的测试桥：`speechSynthesis` 读口返回简化替身，`textToSpeech` 交给原读数。 */
export function legacyReadService(
  speechOf: () => LegacySpeech | undefined,
  hostOf?: (name: string) => unknown,
): ServiceReader {
  return (name) => {
    if (name === 'speechSynthesis') {
      const legacy = speechOf()
      if (legacy === undefined) return undefined
      return fakeHostSpeechService({
        ready: legacy.ready,
        ...(legacy.unavailableReason === undefined ? {} : { unavailableReason: legacy.unavailableReason }),
        ...(legacy.voices === undefined ? {} : { voices: legacy.voices }),
        ...(legacy.profile === undefined ? {} : { profile: legacy.profile }),
        ...(legacy.provider === undefined ? {} : { provider: legacy.provider }),
        ...(legacy.model === undefined ? {} : { model: legacy.model }),
        synthesize: (req, opts) => legacy.synthesize(legacyRequestOf(req), opts),
      })
    }
    return hostOf?.(name)
  }
}
