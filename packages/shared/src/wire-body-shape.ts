/** 写路由 body 的字段名、形状错误与共用读法：构造器住 `wire-bodies.ts`，读口住 `body-readers.ts`（Node 半，zod）。 */
import { TTS_ENGINE_TEXT_FIELDS } from './wire-values.js'
import type {
  ListenState,
  ShelfMetaPatch,
  TtsCastWritableConstraintKind,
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

/** 非空 string[] 的读法（批路由共用一条尺；字段名只进消息不进判据） */
export function readIdList(body: Record<string, unknown> | null, field: string): string[] {
  const v = body?.[field]
  if (!Array.isArray(v) || v.length === 0 || !v.every((x) => typeof x === 'string')) {
    bodyBad(`body 需为非空 { ${field}: string[] }`)
  }
  return v
}

/** 必填串位（去空白后非空才算在场）：缺席/非串/全空白同值 → 点名缺哪个字段 */
export function readRequiredText(body: Record<string, unknown> | null, field: string): string {
  const v = body?.[field]
  const t = typeof v === 'string' ? v.trim() : ''
  if (t === '') bodyBad(`缺 body 字段 ${field}`)
  return t
}

/** 可选串位：缺席原样缺席（不补空串）；在场但不是串 → 400 点名。返回原值不 trim（规整归消费方）。 */
export function readOptionalText(body: Record<string, unknown> | null, field: string): string | undefined {
  const v = body?.[field]
  if (v === undefined) return undefined
  if (typeof v !== 'string') bodyBad(`body.${field} 需为 string`)
  return v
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

/** 纠错账写口的一条约束（只收用户可写的四种；`age` 不给写口）。 */
export interface TtsCastConstraintInput {
  kind: TtsCastWritableConstraintKind
  a: string
  b?: string
  value?: string
  chapterIndex?: number
  fragmentId?: string
}

/** `POST /tts/cast/constraint` 的形状：`add` 带 constraint（可选固定 id），`remove` 带 constraintId。 */
export interface TtsCastConstraintBody {
  bookKey: string
  engine: string
  action: 'add' | 'remove'
  constraintId?: string
  constraint?: TtsCastConstraintInput
}

/** 写路由 body 的构造器（浏览器半唯一出口）与读口（Node 半唯一入口），成对读：`readBodies.x(bodies.x(v))` 必须原样回 v
 *  （wire-builders 测试逐条钉）。 */
/** 编译期绑定：表里每位都必须是 `TtsEngineInput` 的键——加表而写入口没接 = tsc 红。 */
type Assert<T extends true> = T
export type _PutTextFieldsBindInput = Assert<TtsEngineTextField extends keyof TtsEngineInput ? true : false>

/** 反向：可编辑位只有表里这三格；给写入口加非文本可编辑位而构造器/读口没接，编译期无声——这一向堵住。 */
export type _PutTextFieldsCoverInput = Assert<
  Exclude<keyof TtsEngineInput, 'name' | 'url' | 'auth' | 'voices'> extends TtsEngineTextField ? true : false
>

/** 对象位（cookie/header 表）：非对象、null、数组不算在场；值必须是字符串——混进对象/数字会原样进 SourceAuth，
 *  被 fetch 强转成垃圾出站头。形状错在边界处报。 */
export function readRecordField(body: Record<string, unknown>, field: string): Record<string, string> | undefined {
  const v = body[field]
  if (v === undefined) return undefined
  if (typeof v !== 'object' || v === null || Array.isArray(v) || !Object.values(v).every((x) => typeof x === 'string'))
    bodyBad(`body 需为 { ${BODY.cookies}: Record<string,string>, ${BODY.headers}?: Record<string,string> }`)
  return v as Record<string, string>
}

/** 音色表形状判据（单点：引擎写口与订阅导入共用）：数组且逐项 `{ id, name }` 两格非空串才在场；形状不符 = 该键缺席
 *  （坏表整键不带）；空数组合法 = 整组清掉。在场时只投影 id/name（订阅可能带 lang 等额外键，落盘会让持久化形状长出
 *  本仓不消费的字段）。PUT 写口另加一道：在场但形状不符落 400（用户刚提交的数据不能静默丢）。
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
  return (value as TtsVoice[]).map((voice) => ({ id: voice.id, name: voice.name }))
}

/** `PUT shelf/:key` body 的字段事实（不裁决形态）：meta = 顶层认得出的书目元数据（空 title 是事实，不是缺席）；
 *  patch = body.patch 是对象才非 null；progress = 两键都是 number 才非 null；listen = 六键类型对才非 null
 *  （可空位必须是在场的 `string | null`）。四形态优先级与「皆无 → 400」是派发，归 dispatch 的 shelfPut 臂。
 */
export interface ShelfPutFields {
  meta: ShelfMetaPatch
  patch: ShelfMetaPatch | null
  progress: { chapterIndex: number; offsetRatio: number } | null
  listen: ListenState | null
}
