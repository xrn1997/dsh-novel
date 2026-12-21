/** 写路由 body 的字段名、形状错误与共用读法：构造器住 `wire-bodies.ts`，读口住 `body-readers.ts`（Node 半，zod）。 */
import type { TtsCastGender } from './cast-gender.js'
import { TTS_ENGINE_TEXT_FIELDS } from './wire-values.js'
import { TTS_VOICE_AGE_GROUPS, TTS_VOICE_GENDERS, TTS_VOICE_LANGUAGES } from './wire-values.js'
import type {
  ListenState,
  ShelfMetaPatch,
  TtsEngineInput,
  TtsEngineTextField,
  TtsMode,
  TtsVoice,
} from './wire-values.js'

// 所有写路由的键名都必须有主人：wire 单点承诺 body 构造器与读口成对，两者同住这里（答的是同一件事
// 「这个 body 长什么样」），分家就生成两份抄本。本文件 inline 进 client bundle，以下全部零运行时依赖。

/** 引擎文本位的 body 键名（值 = 键名本身）：与 `TTS_ENGINE_TEXT_FIELDS` 同源，不另抄七行。 */
const TTS_ENGINE_TEXT_BODY = Object.fromEntries(TTS_ENGINE_TEXT_FIELDS.map((field) => [field, field] as const)) as {
  readonly [K in TtsEngineTextField]: K
}

/** body 字段名（只列 query 那侧没有的词）。与 `PARAMS` 撞上的业务名词沿用 `PARAMS`，不造第二个字面量——
 *  body 与 query 是两条轴，同名是语义一致。 */
export const BODY = {
  ...TTS_ENGINE_TEXT_BODY,
  files: 'files',
  jobId: 'jobId',
  /** 分类轮次的批次号：重试沿用同一轮 id，停止请求只有带它才分得开新旧批。 */
  batch: 'batch',
  text: 'text',
  ids: 'ids',
  keys: 'keys',
  enabled: 'enabled',
  aiSearch: 'aiSearch',
  /** 能力授权 body 的三个可写位（`cookie` 是单数位：与登录态的 `cookies` 不是同一件事） */
  net: 'net',
  cookie: 'cookie',
  webview: 'webview',
  patch: 'patch',
  progress: 'progress',
  chapterIndex: 'chapterIndex',
  offsetRatio: 'offsetRatio',
  /** 听书细节轨（`ShelfBook.listen` 的写口）：段号 + 播放参数；章 + 比例的共用位置不在这里 */
  listen: 'listen',
  paragraphIndex: 'paragraphIndex',
  engineId: 'engineId',
  voice: 'voice',
  rate: 'rate',
  volume: 'volume',
  /** 分片合成的可选三格：语气指令 / 旁白兜底音色 / 说话人审计身份（都不进缓存键的源身份） */
  instruction: 'instruction',
  fallbackVoice: 'fallbackVoice',
  speakerId: 'speakerId',
  /** 选角写口：旁白音色 / 模式沿用 `PARAMS.mode`；音色锁是 `{ entityId, voiceId }` 单条。 */
  narratorVoiceId: 'narratorVoiceId',
  voiceLock: 'voiceLock',
  entityId: 'entityId',
  voiceId: 'voiceId',
  /** 纠错账写口：动作 + 可选 constraintId / constraint 体。 */
  action: 'action',
  constraintId: 'constraintId',
  constraint: 'constraint',
  a: 'a',
  b: 'b',
  value: 'value',
  fragmentId: 'fragmentId',
  runLogin: 'runLogin',
  loginAction: 'loginAction',
  cookies: 'cookies',
  headers: 'headers',
  loginInfo: 'loginInfo',
  /** 引擎订阅导入的两条来路（恰一）：粘贴 JSON / 拉取 URL；URL 位沿用 `PARAMS.url`。 */
  json: 'json',
  /** 引擎音色表（订阅数据）：put 可整组替换，缺席 = 保留盘上那份 */
  voices: 'voices',
  /** 只写凭据槽（`TtsEngineInput.auth` = cookies/headers/loginInfo 三键）：投影永远读不回来 */
  auth: 'auth',
} as const

/** body 形状不符（缺字段、类型错、空数组）。消息文本就是给终端用户的 400 说明：判据住这里，状态码归传输层（`ADR-0016`）。 */
export class BodyShapeError extends Error {}

export function bodyBad(message: string): never {
  throw new BodyShapeError(message)
}

/** 一条导入文件：`name` 是上传文件名（粘贴那路给标签），坏文件由导入任务在 `fileErrors` 点名；`text` 是原文，解析归服务端。 */
export interface ImportFileBody {
  name: string
  text: string
}

/** `PUT /tts/cast` 的形状：书 + 引擎定位，可选旁白音色 / 模式 / 单条音色锁。 */
export interface TtsCastPutBody {
  bookKey: string
  engine: string
  narratorVoiceId?: string
  mode?: TtsMode
  voiceLock?: { entityId: string; voiceId: string | null }
}

export type TtsCastConstraintInput =
  | { kind: 'alias' | 'not-same'; a: string; b: string }
  | { kind: 'gender'; a: string; value: TtsCastGender }
  | { kind: 'speaker-override'; a: string; value: string; chapterIndex: number; fragmentId: string }
  | { kind: 'exclude-entity'; a: string }

export type TtsCastConstraintBody = { bookKey: string; engine: string } & (
  | { action: 'add'; constraintId?: string; constraint: TtsCastConstraintInput }
  | { action: 'remove'; constraintId: string }
)

/** 写路由 body 的构造器（浏览器半唯一出口）与读口（Node 半唯一入口），成对读：`readBodies.x(bodies.x(v))` 必须原样回 v
 *  （wire-builders 测试逐条钉）。 */
/** 编译期绑定：表里每位都必须是 `TtsEngineInput` 的键——加表而写入口没接 = tsc 红。 */
type Assert<T extends true> = T
export type _PutTextFieldsBindInput = Assert<TtsEngineTextField extends keyof TtsEngineInput ? true : false>

/** 反向：可编辑位只有表里这三格；给写入口加非文本可编辑位而构造器/读口没接，编译期无声——这一向堵住。 */
export type _PutTextFieldsCoverInput = Assert<
  Exclude<keyof TtsEngineInput, 'name' | 'url' | 'auth' | 'voices'> extends TtsEngineTextField ? true : false
>

/** 音色目录声明的读法：只收 `TTS_VOICE_*` 列出的值，别的写法按缺席（宁缺勿猜，也不静默丢用户提交的字段）。 */
function declaredOf<T extends string>(allowed: readonly T[], value: unknown): T | undefined {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : undefined
}

/** 音色表形状判据（单点：引擎写口与订阅导入共用）：数组且逐项 `{ id, name }` 两格非空串才在场；形状不符 = 该键缺席
 *  （坏表整键不带）；空数组合法 = 整组清掉。在场时投影 id/name 与三格目录声明（`language` / `gender` / `ageGroup`，
 *  选角与分档都在消费它们）；不认识的声明值按缺席，不把用户的输入悄悄改写成别的音色。PUT 写口另加一道：
 *  在场但形状不符落 400（用户刚提交的数据不能静默丢）。
 */
export function readTtsVoices(value: unknown): TtsVoice[] | undefined {
  if (value === undefined) return undefined
  const itemOk = (x: unknown): boolean =>
    typeof x === 'object' &&
    x !== null &&
    !Array.isArray(x) &&
    typeof (x as { id?: unknown }).id === 'string' &&
    (x as { id: string }).id.trim() !== '' &&
    typeof (x as { name?: unknown }).name === 'string' &&
    (x as { name: string }).name.trim() !== ''
  if (!Array.isArray(value) || !value.every(itemOk)) return undefined
  return (value as TtsVoice[]).map((voice) => {
    const language = declaredOf(TTS_VOICE_LANGUAGES, voice.language)
    const gender = declaredOf(TTS_VOICE_GENDERS, voice.gender)
    const ageGroup = declaredOf(TTS_VOICE_AGE_GROUPS, voice.ageGroup)
    return {
      // 与写口 zod `.trim().min(1)` 同口径：id / name 两侧都去首尾空白。
      id: voice.id.trim(),
      name: voice.name.trim(),
      ...(language === undefined ? {} : { language }),
      ...(gender === undefined ? {} : { gender }),
      ...(ageGroup === undefined ? {} : { ageGroup }),
    }
  })
}

export type ShelfPutFields =
  | { kind: 'add'; meta: ShelfMetaPatch & { title: string } }
  | { kind: 'patch'; patch: ShelfMetaPatch }
  | { kind: 'progress'; progress: { chapterIndex: number; offsetRatio: number } }
  | { kind: 'listen'; listen: ListenState }
