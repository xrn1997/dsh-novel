/** 听书面：引擎订阅、合成请求/回执与能力画像。 */
// ── 听书面（朗读引擎订阅注册表；落盘 tts-engines.json）──────────────────────

/** 音色表一行：`id` 是跨引擎不通用的身份，`name` 是上屏显示名；界面只认这条形状。 */
/** 音色目录声明值的唯一住处：写口（zod）、落盘读口（`readTtsVoices`）与适配器共用这一份；
 *  读口只收这里的值，别的写法按缺席处理——不静默扩形状，也不静默丢用户提交的字段。 */
export const TTS_VOICE_LANGUAGES = ['zh', 'en', 'ja', 'ko'] as const
export const TTS_VOICE_GENDERS = ['male', 'female'] as const
export const TTS_VOICE_AGE_GROUPS = ['child', 'teen', 'young', 'adult', 'middle', 'elder'] as const

export interface TtsVoice {
  id: string
  name: string
  language?: (typeof TTS_VOICE_LANGUAGES)[number]
  gender?: (typeof TTS_VOICE_GENDERS)[number]
  ageGroup?: (typeof TTS_VOICE_AGE_GROUPS)[number]
}

/** 朗读引擎对外投影（`TtsEngineRegistry.list`）：绝不含 auth，只给 hasAuth 布尔位；与书源相反，`header` / `jsLib`
 *  等文本位原样外发（订阅本体内容，编辑与导出要回读——把密钥写在 header 里的订阅也会带出，本机读口）。
 *  实体 `HttpTtsEngine` 住 `services/types.ts`，两向相等由 `services/tts/tts-engines.ts` 的编译期断言钉住。
 */
export interface TtsEnginePublic {
  id: string
  name: string
  url: string
  contentType?: string
  /** 静态请求头（legado HttpTTS 的 `header` 字段）：订阅内容的一部分，随投影外发 */
  header?: string
  jsLib?: string
  /** 源声明的音色表：在场 = 有可选列表，缺席 = 界面不渲染音色行。 */
  voices?: TtsVoice[]
  /** 最近一次变更时刻：由注册表在 put / 导入时盖章，不来自 wire */
  lastUpdateTime?: number
  hasAuth: boolean
}

/** 朗读引擎写入口：id 不在其中（身份/路径参数，导入条自带那格由注册表收口）。`auth` 是只写凭据槽，投影永远读不回来。
 *  三态：缺席 = 保留盘上凭据；非空 = 覆盖；显式空凭据 = 删掉 auth。落位判据住 `authOf`。 */
export interface TtsEngineInput {
  name: string
  url: string
  contentType?: string
  header?: string
  jsLib?: string
  auth?: { cookies: Record<string, string>; headers?: Record<string, string>; loginInfo?: Record<string, string> }
  /** 音色表是订阅数据：导入条携带、put 可整组替换。缺席 = 保留盘上那份；显式数组（含空）= 整组替换/清掉——与 `auth` 同族。 */
  voices?: TtsVoice[]
}

/** 朗读引擎可编辑的纯文本位：只收合成链真的会读的三格（contentType 参与响应判定，header/jsLib 参与请求求值）。
 *  legado 的其余字段本仓没有对应能力，不导入、不摆假开关。 */
export const TTS_ENGINE_TEXT_FIELDS = ['contentType', 'header', 'jsLib'] as const
export type TtsEngineTextField = (typeof TTS_ENGINE_TEXT_FIELDS)[number]

/** 引擎导入回执：added/updated 按 id 是否已在表分；failed 逐条剪除——`index` 是导入 JSON 数组下标（单对象即 0），
 *  坏条只剪自己。 */
export interface TtsEngineImportReceipt {
  added: number
  updated: number
  failed: { index: number; message: string }[]
}

/** 章节导演可选模型的一条（配置页下拉的读面）：`id` 是路由身份，`name` 只是显示名。 */
export interface DirectorModelOption {
  id: string
  name?: string
}

/** 宿主 llm 服务的服务商与其模型：按 `listProviders()` 的注册序列出，不另排序。 */
export interface DirectorModelProvider {
  id: string
  name?: string
  models: DirectorModelOption[]
}

/** 章节导演模型目录。
 *  `available` 区分「宿主没有可认的 llm 服务」与「服务在但没有模型」：两者在设置页是两种文案，
 *  也对应「章节导演整条不可用」与「可选模型为空」两种后果。`failedProviders` 只报模型清单读取失败的家数——
 *  失败半径按服务商剪，成功的那几家照常列出。 */
export interface DirectorModelCatalog {
  available: boolean
  providers: DirectorModelProvider[]
  failedProviders: number
}

// ── 听书面（段合成与引擎源清单）──────────────────────────────────────────
// 一段正文 → 音频字节的合成请求/回执与引擎源清单行形状：路由面与浏览器播放层共用；全部是类型（零运行时依赖）。

/** 听书全局缺省的唯一字面量主人：Node 配置表与 served 读数、浏览器播放层回退链都引这里；两半各写一份字面量，
 *  改缺省只会改到一边。缓存容量缺省不在此列（主人是 Node 半 `tts-cache.ts`）。 */
export const TTS_DEFAULTS = {
  engineId: 'builtin:baidu',
  rate: 1,
  volume: 0.8,
  prefetchParagraphs: 10,
} as const

/** 语速 / 音量的值域：配置 schema、门面值域闸、播放层夹取与界面滑杆共读。`step` 只服务界面滑杆；配置页按
 *  「一位小数」档校验，两档别混。 */
export const TTS_RATE = { min: 0.5, max: 3, step: 0.1 } as const
export const TTS_VOLUME = { min: 0, max: 1, step: 0.05 } as const

/** 旁白不是角色：实体 ID 与显示名各只有一个拼写。Node 半、浏览器半与导演回执都从这里认。 */
export const NARRATOR_ENTITY_ID = '__narrator__'
export const NARRATOR_DISPLAY_NAME = 'narrator'

/** 第一人称主角的稳定占位键：书级实体图谱建立前，叙述里的「我」都用它。 */
export const PROTAGONIST_I_ENTITY_ID = '__protagonist_i__'
/** 主角占位的缺省显示串；界面按语言换词，不直接上屏。 */
export const PROTAGONIST_DISPLAY_NAME = '我'

/** 旁白判据：实体键或显示名任一命中。两半共用，别在各自模块再抄一份 Set。 */
export function isNarratorSpeaker(idOrName: string | null | undefined): boolean {
  return idOrName === NARRATOR_ENTITY_ID || idOrName === NARRATOR_DISPLAY_NAME
}

/** 主角占位判据：实体键或显示名任一命中。 */
export function isProtagonistSpeaker(idOrName: string | null | undefined): boolean {
  return idOrName === PROTAGONIST_I_ENTITY_ID || idOrName === PROTAGONIST_DISPLAY_NAME
}

/** 浏览器直出源的身份字面量主人（跨半共享）：不产字节、不经合成服务；浏览器半据它切分支。 */
export const BROWSER_TTS_ENGINE_ID = 'browser:local'

/** 宿主语音服务源的**身份字面量主人**（跨半共享）：它不是注册表引擎，id 由合成面钉死。 */
export const CORDIS_TTS_ENGINE_ID = 'cordis:speechSynthesis'

/** 宿主 textToSpeech 的保留 id。 */
export const HOST_TTS_SERVICE_ID = 'cordis:textToSpeech'

/** 朗读源的保留 id：`builtin:` 前缀 + 上面三枚。收下同名注册表 id 会在源清单多出一行必 `TTS_ENGINE_MISSING`
 *  的幽灵源；判据只住这一处（写入口、导入逐条剪除、落盘读口共用）。 */
export const TTS_RESERVED_ID_PREFIX = 'builtin:'

export function isReservedTtsEngineId(id: string): boolean {
  return (
    id.startsWith(TTS_RESERVED_ID_PREFIX) ||
    id === HOST_TTS_SERVICE_ID ||
    id === CORDIS_TTS_ENGINE_ID ||
    id === BROWSER_TTS_ENGINE_ID
  )
}

/** 一段合成的请求：`text` 是一个播放单元；`rate` 是播放语速倍率；`voice` 缺省 = 该源不用音色（缺省音色由源决定，wire 不编 id）。
 *  分片合成追加的三格：`instruction` 是语气指令（是否真发给上游由适配器按能力画像裁决），
 *  `fallbackVoice` 是单片降级时切回的旁白音色，`speakerId` 只用于日志 / 审计（不参与缓存键的源身份）。
 *  整章导出追加 `voiceDesignPrompt`：**只由整章有声剧导出（`services/tts/drama-export.ts`）填**，逐片流式合成
 *  的 body 读口刻意不认这一格——T0 隔离红线不在 HTTP 面开口子。 */
export interface SynthesisRequest {
  engineId: string
  text: string
  rate: number
  voice?: string
  instruction?: string
  fallbackVoice?: string
  speakerId?: string
  voiceDesignPrompt?: string
  /** **仅整章导出内部使用**：要求宿主返回的容器格式。导出要按片插真实静音并重算头，
   *  MP3 做不到可移植的静音帧，故导出固定请求 WAV；逐片合成不填（HTTP body 读口也不认这一格）。 */
  format?: 'wav' | 'mp3'
}

/** 单片降级回执：上游拒收角色音色 / 指令后，服务内剥离参数并按旁白音色重试成功才会出现。
 *  客户端拿它正常出声、记非致命黄标，**不**计入连续失败（不变量 7）。 */
export interface TtsDegradedReceipt {
  reason: string
  fellBackToNarrator: boolean
  usedVoice?: string
}

/** 合成回执：音频已落缓存，浏览器拿 `key` 去音频读口取字节；响应类型由读口按缓存侧车报出。
 *  `playbackRate` = 拿到字节后播放端还要乘的倍率（1 = 引擎已按用户语速念过）：服务端念不到的那截由播放端补。
 *  值随字节进缓存侧车，命中时不许按「此刻引擎能力」重算。
 *  `degraded` 在场 = 这一份字节是服务内降级重试的产物（仍可正常播放）。
 */
export interface SynthesisReceipt {
  key: string
  playbackRate: number
  degraded?: TtsDegradedReceipt
}

/** 宿主朗读服务此刻的健康读数：专为「这一行为什么不在清单里」而设；`reason` 是服务方稳定原因码，原样带过。 */
export type HostSpeechHealth = { state: 'absent' } | { state: 'not-ready'; reason?: string } | { state: 'ready' }

/** 源清单路由的完整值：清单 + 宿主服务健康——同一份能力读数算出来，避免两次快照各说一套。 */
export interface TtsSourcesView {
  sources: TtsSourceInfo[]
  hostSpeech: HostSpeechHealth
  /** 按源 id 的「为什么不在清单里」读数（只记非 ready 的源）：`hostSpeech` 就是其中 cordis 源那一格。
   *  清单仍然只列此刻可用的源；这一格只回答缺席 / 未就绪，不冒充第二份清单。 */
  sourceHealth?: Record<string, HostSpeechHealth>
}

/** 引擎源清单的一行（`TtsService.sourcesView`）。清单只列此刻可用的源；不可用/缺席不出现，不灰着造禁用态
 *  （客户端给「宿主服务未安装」补的行是本地展示，不属本契约）。`name` 只属于订阅数据（`kind:'http'` 带订阅自己的
 *  名字）；内置/cordis/浏览器源不投展示名，浏览器按 kind / id 从客户端文案单点取词。
 *  `voices` 缺席 = 没有音色列表；生产侧没有「有能力但零音色」的来路，空数组不是第二档。
 *  源的能力限制由客户端按 kind 取词，服务端不投自由文本。
 */
export interface TtsSourceInfo {
  id: string
  name?: string
  kind: 'builtin' | 'http' | 'cordis' | 'browser' | 'service'
  voices?: TtsVoice[]
  /** 引擎能力分档（`services/tts/profile.ts` 的 `profileOf` 唯一产出）；缺席 = 未知 → 消费方按 T0 处理。 */
  profile?: TtsSourceProfile
}

/**
 * 引擎能力分档：T0 单声 / T1 多声 / T2 指令。判据是**可读能力位**的纯函数（Node 半 `profileOf`），
 * 浏览器半只消费、不重算。分档是闸门：T0 不许出角色块，T2 才允许逐片指令。
 */
export type TtsEngineTier = 'T0' | 'T1' | 'T2'

/** 语气指令形态：`none` 不收指令；`free` 收自由文本；`enum` 只收 `instructionEnumIds` 里的枚举 id
 *  （外部适配器传枚举外文本会 400，故必须与自由文本分开）。 */
export type TtsInstructionKind = 'none' | 'free' | 'enum'

/** 静态画像的来源标记：预置表 / 用户纠错 / 未知（未知不等于中性，选角面按未知处理）。 */
export type TtsFeatureSource = 'builtin-preset' | 'user' | 'unknown'

/** 一个朗读源此刻的能力画像（`profileOf` 的唯一产出形状）。 */
export interface TtsSourceProfile {
  tier: TtsEngineTier
  /** 同语种音色数（`V_zh`）：如小米 8 个音色里中文 4 个。未知语种按保守保留计入（不误杀自定义音色）。 */
  voiceCountSameLang: number
  instructionKind: TtsInstructionKind
  /** `instructionKind === 'enum'` 时合法枚举清单（进指纹时排序拷贝：集合相同 → 指纹相同）。 */
  instructionEnumIds?: string[]
  hasAudioTags: boolean
  hasServerRate: boolean
  /** 音色设计（VoiceDesign）：无稳定音色 id，只进整章导出，不进逐片合成。 */
  hasVoiceDesign: boolean
  /** 进章计划缓存键的确定性指纹（能力位变 → 指纹变）。 */
  profileFingerprint: string
}

// ── 有声剧章计划（分片播放的跨半契约）──────────────────────────────────

/** 有声剧播放模式：单声整段 / 多声分片 / 逐片指令；引擎档位低于请求档位时由服务端钳位。 */
export type TtsMode = 'single' | 'multi' | 'expressive'

/** 模式的完整值集合：query / body 校验与界面枚举都从这里取，别各写一份字面量。 */
export const TTS_MODES: readonly TtsMode[] = ['single', 'multi', 'expressive']

/** 认不出的模式值不是「猜一档」，是非法输入。 */
export function isTtsMode(value: unknown): value is TtsMode {
  return value === 'single' || value === 'multi' || value === 'expressive'
}

/** 档位对模式的硬上限：T0 只有单声，T1 到多声，T2 全开。 */
export function ttsModesForTier(tier: TtsEngineTier): readonly TtsMode[] {
  if (tier === 'T0') return ['single']
  if (tier === 'T1') return ['single', 'multi']
  return TTS_MODES
}

/** 新书的缺省模式：T0 单声、T1 多声、T2 逐片指令。 */
export function defaultTtsModeForTier(tier: TtsEngineTier): TtsMode {
  if (tier === 'T0') return 'single'
  return tier === 'T1' ? 'multi' : 'expressive'
}

/** 十种固定情绪标签：与规划器 `EmotionTag` 同一张表，线上值不得临时造词。 */
export type TtsEmotionTag =
  | 'neutral'
  | 'happy'
  | 'sad'
  | 'angry'
  | 'fear'
  | 'whisper'
  | 'serious'
  | 'sarcastic'
  | 'excited'
  | 'tender'

/** 情绪标签的完整值集合：磁盘计划校验与界面字典查键都从这里认，别各写一份字面量。 */
export const TTS_EMOTION_TAGS: readonly TtsEmotionTag[] = [
  'neutral',
  'happy',
  'sad',
  'angry',
  'fear',
  'whisper',
  'serious',
  'sarcastic',
  'excited',
  'tender',
]

/** 认不出的情绪标签不是「按中性显示」：磁盘计划按坏形状处理，界面按缺省键取词。 */
export function isTtsEmotionTag(value: unknown): value is TtsEmotionTag {
  return typeof value === 'string' && (TTS_EMOTION_TAGS as readonly string[]).includes(value)
}

/** 一章里的一个播放分片：`paragraphIndex` 是正文段号（高亮与持久化只认它），`fragmentIndex` 是**段内**片序（与 `RawFragment` 同义）。 */
export interface TtsPlanFragment {
  id: string
  paragraphIndex: number
  fragmentIndex: number
  charStart: number
  charEnd: number
  text: string
  kind: 'narration' | 'dialogue' | 'inner-monologue'
  speakerId: string
  speakerName: string
  voiceId?: string
  emotionTag: TtsEmotionTag
  instruction?: string
  pauseBeforeMs: number
  pauseAfterMs: number
  confidence: number
  isLowConfidence?: boolean
}

/** 章计划里的角色摘要：`voiceId` 是本次确定性占位指派的结果（选角会替换整份指派）。 */
export interface TtsChapterCastItem {
  speakerId: string
  speakerName: string
  mentionCount: number
  dialogueCount: number
  voiceId?: string
  locked?: boolean
  /** 当前引擎没有命中已存的分引擎锁定（临时按画像规则分配）；旧引擎的锁仍在。 */
  lockMissingOnEngine?: boolean
}

/** `GET /tts/plan` 的完整值：一章的分片清单 + 选角摘要 + 缓存身份。 */
export interface TtsChapterPlan {
  planKey: string
  planVersion: number
  bookKey: string
  identityKey: string | null
  /** 角色图谱的存储键（强身份 = identityKey；弱身份 = `book-<hash>`）。计划磁盘缓存与删书清理
   *  以它为根，和 `tts-graph/<storageKey>.json` 同键；缺席 = 旧调用方（按 identityKey/bookKey 回退）。 */
  storageKey?: string
  chapterIndex: number
  effectiveTier: TtsEngineTier
  mode: TtsMode
  profileFingerprint: string
  fragments: TtsPlanFragment[]
  castSummary: TtsChapterCastItem[]
  collisionBudgetExceeded?: boolean
  directorPending?: boolean
  generatedAt: number
}

/** 音色特征向量：选角面按语种池内的性别/年龄/温度/能量拟合（`featureSource` 标记来源）。 */
export interface TtsVoiceFeatureVector {
  gender: number
  age: number
  warmth: number
  energy: number
  featureSource: TtsFeatureSource
}
