/**
 * 写路由 body 的读口（Node 半唯一入口）：用 `zod` 做形状校验，再映射成 wire 类型。
 *
 * 与 `wire-bodies.ts` 成对读：`readBodies.x(bodies.x(v))` 必须原样回 v（wire-builders 测试逐条钉）。
 * 本文件只在 Node 半被 `packages/server/src/api/dispatch.ts` import；浏览器半只消费 `wire-bodies.ts` 的构造器，
 * 因此 `zod` 不会进客户端 bundle，`wire` 值形状模块也继续保持零外部运行时依赖。
 */
import { z } from 'zod'
import { BODY, bodyBad } from './wire-body-shape.js'
import type {
  ImportFileBody,
  ShelfPutFields,
  TtsCastConstraintBody,
  TtsCastConstraintInput,
  TtsCastPutBody,
} from './wire-body-shape.js'
import { CAPABILITY_PATCH_KEYS, TTS_ENGINE_TEXT_FIELDS, isTtsMode, pickShelfMeta } from './wire-values.js'
import type {
  SourceCapabilityPatch,
  SynthesisRequest,
  TtsCastOrganizeBody,
  TtsDramaExportStartBody,
  TtsEngineInput,
  TtsMode,
} from './wire-values.js'
import { PARAMS } from './wire-routes.js'

/** zod 失败 → 400 文案：路径就是字段名，缺哪个字段/哪个键错都点名到。 */
function fail(error: z.ZodError, fallback: string): never {
  const issue = error.issues[0]
  const path = issue === undefined ? '' : issue.path.join('.')
  if (path === '') bodyBad(issue === undefined ? fallback : `${fallback}：${issue.message}`)
  bodyBad(`body.${path} ${issue?.message ?? '形状不合法'}`)
}

/** 对象 body（不是 null）才认；空体按缺字段走到各 schema 的 required。 */
const recordOf = (body: Record<string, unknown> | null): Record<string, unknown> => body ?? {}

const parse = <T>(schema: z.ZodType<T>, body: Record<string, unknown> | null, fallback: string): T => {
  const result = schema.safeParse(recordOf(body))
  if (!result.success) fail(result.error, fallback)
  return result.data
}

const textRecord = z.record(z.string(), z.string())
const idList = z.array(z.string()).min(1)
const anyNumber = z.custom<number>((value) => typeof value === 'number')

const readBool = (body: Record<string, unknown> | null, field: string): boolean => {
  const result = z.boolean().safeParse(recordOf(body)[field])
  if (!result.success) bodyBad(`body 需为 { ${field}: boolean }`)
  return result.data
}

const files = z.array(z.object({ [PARAMS.name]: z.string(), [BODY.text]: z.string() })).min(1)
const bool = z.boolean()
const trimmableText = z.string().trim().min(1)
const optionalText = z.string().optional()
const finiteNumber = z.number()

/** 非空 string[] 的读法（批路由共用一条尺；字段名只进消息不进判据） */
const readIdList = (body: Record<string, unknown> | null, field: string): string[] => {
  const result = idList.safeParse(recordOf(body)[field])
  if (!result.success) bodyBad(`body 需为非空 { ${field}: string[] }`)
  return result.data
}

/** 必填串位（去空白后非空才算在场）：缺席/非串/全空白同值 → 点名缺哪个字段 */
const readRequiredText = (body: Record<string, unknown> | null, field: string): string => {
  const result = trimmableText.safeParse(recordOf(body)[field])
  if (!result.success) bodyBad(`缺 body 字段 ${field}`)
  return result.data
}

type CapabilityKey = (typeof CAPABILITY_PATCH_KEYS)[number]
type CapabilityPatchShape = {
  [K in CapabilityKey]: z.ZodOptional<z.ZodType<NonNullable<SourceCapabilityPatch[K]>>>
}

/** 能力 patch 的键集归 `CAPABILITY_PATCH_KEYS`：`satisfies` 在编译期钉住每个键都有值 schema，不另抄键名。 */
const capabilityPatchShape = {
  [BODY.net]: z.enum(['public', 'private']).optional(),
  [BODY.cookie]: z.enum(['site', 'none']).optional(),
  [BODY.webview]: z.boolean().optional(),
} satisfies CapabilityPatchShape

const capabilityPatch = z.object(capabilityPatchShape).strict()

const importBody = z.object({ [BODY.files]: files })
const batchEnabledBody = z.object({ [BODY.ids]: idList, [BODY.enabled]: bool })
const batchAiSearchBody = z.object({ [BODY.ids]: idList, [BODY.aiSearch]: bool })
const sourceIdsSchema = z.array(z.string())

const progressBody = z.object({ [BODY.chapterIndex]: anyNumber, [BODY.offsetRatio]: anyNumber })
const nullableText = z.union([z.string(), z.null()])
const listenBody = z.object({
  [BODY.chapterIndex]: anyNumber,
  [BODY.paragraphIndex]: anyNumber,
  [BODY.engineId]: nullableText,
  [BODY.voice]: nullableText,
  [BODY.rate]: anyNumber,
  [BODY.volume]: anyNumber,
})

const synthesizeBody = z.object({
  [BODY.engineId]: trimmableText,
  [BODY.text]: trimmableText,
  [BODY.rate]: finiteNumber,
  [BODY.voice]: z.string().max(500).optional(),
  [BODY.instruction]: z.string().max(500).optional(),
  [BODY.fallbackVoice]: z.string().max(500).optional(),
  [BODY.speakerId]: z.string().max(500).optional(),
})

const engineImportBody = z
  .object({ [BODY.json]: z.string().optional(), [PARAMS.url]: z.string().optional() })
  .refine((v) => (v[BODY.json] === undefined) !== (v[PARAMS.url] === undefined), {
    error: `body 需恰带 ${BODY.json} 或 ${PARAMS.url} 之一`,
  })

/** 登录态形状（引擎写口与 cookie 录入共用）：cookies 必填，headers/loginInfo 可选。 */
const authBody = z.object({
  [BODY.cookies]: textRecord,
  [BODY.headers]: textRecord.optional(),
  [BODY.loginInfo]: textRecord.optional(),
})

const enginePutBody = z.object({
  [PARAMS.name]: z.string(),
  [PARAMS.url]: z.string(),
  ...Object.fromEntries(TTS_ENGINE_TEXT_FIELDS.map((field) => [BODY[field], z.string().optional()])),
  [BODY.voices]: z.array(z.object({ id: z.string().trim().min(1), name: z.string().trim().min(1) })).optional(),
  [BODY.auth]: authBody.optional(),
})

const modeText = z.string().optional()
const voiceLockBody = z.object({ [BODY.entityId]: trimmableText, [BODY.voiceId]: nullableText })
const castPutBody = z.object({
  [PARAMS.bookKey]: trimmableText,
  [PARAMS.engine]: trimmableText,
  [BODY.narratorVoiceId]: optionalText,
  [PARAMS.mode]: modeText,
  [BODY.voiceLock]: voiceLockBody.optional(),
})

const constraintInput = z.object({
  [PARAMS.kind]: z.enum(['speaker-override', 'alias', 'not-same', 'gender', 'exclude-entity']),
  [BODY.a]: trimmableText,
  [BODY.b]: optionalText,
  [BODY.value]: optionalText,
  [BODY.chapterIndex]: z.number().int().nonnegative().optional(),
  [BODY.fragmentId]: optionalText,
})

const constraintBody = z.object({
  [PARAMS.bookKey]: trimmableText,
  [PARAMS.engine]: trimmableText,
  [BODY.action]: z.enum(['add', 'remove']),
  [BODY.constraintId]: optionalText,
  [BODY.constraint]: constraintInput.optional(),
})

const dramaExportBody = z.object({
  [PARAMS.bookKey]: trimmableText,
  [PARAMS.chapter]: z.number().int().nonnegative(),
  [PARAMS.engine]: trimmableText,
  [PARAMS.voice]: optionalText,
  [PARAMS.mode]: modeText,
})

const castOrganizeBody = z.object({
  [PARAMS.bookKey]: trimmableText,
  [PARAMS.engine]: trimmableText,
  [BODY.chapterIndex]: z.number().int().nonnegative().optional(),
})

const authLoginInfoBody = z.object({ [BODY.loginInfo]: textRecord })

const forbiddenKey = (value: string | undefined): boolean =>
  value === '__proto__' || value === 'constructor' || value === 'prototype'

const readableMode = (value: string | undefined): TtsMode | undefined => {
  if (value === undefined || value === '') return undefined
  if (!isTtsMode(value)) bodyBad(`body.${PARAMS.mode} 需为 single / multi / expressive`)
  return value
}

/** 读口面与旧实现逐键一致：19 个键，构造器/读口成对往返由 wire-builders 测试钉住。 */
export const readBodies = {
  import: (body: Record<string, unknown> | null): { files: ImportFileBody[] } => ({
    files: parse(importBody, body, 'body 需为非空 files 数组')[BODY.files],
  }),
  ids: (body: Record<string, unknown> | null): string[] => readIdList(body, BODY.ids),
  keys: (body: Record<string, unknown> | null): string[] => readIdList(body, BODY.keys),
  enabled: (body: Record<string, unknown> | null): boolean => readBool(body, BODY.enabled),
  aiSearch: (body: Record<string, unknown> | null): boolean => readBool(body, BODY.aiSearch),
  sourceCapabilities: (body: Record<string, unknown> | null): SourceCapabilityPatch => {
    const patch = parse(capabilityPatch, body, 'body 含不认识的授权位')
    // exactOptionalPropertyTypes 不许把 zod optional 输出的显式 undefined 直接交给 patch 类型；
    // 逐位只搬在场键（键集由 capabilityPatchShape 的 satisfies 钉住）
    const net = patch[BODY.net]
    const cookie = patch[BODY.cookie]
    const webview = patch[BODY.webview]
    return {
      ...(net === undefined ? {} : { net }),
      ...(cookie === undefined ? {} : { cookie }),
      ...(webview === undefined ? {} : { webview }),
    }
  },
  batchEnabled: (body: Record<string, unknown> | null): { ids: string[]; enabled: boolean } =>
    parse(batchEnabledBody, body, 'body 需为非空 ids 与 enabled'),
  batchAiSearch: (body: Record<string, unknown> | null): { ids: string[]; aiSearch: boolean } =>
    parse(batchAiSearchBody, body, 'body 需为非空 ids 与 aiSearch'),
  searchJob: (body: Record<string, unknown> | null): { keyword: string; sourceIds?: string[] } => {
    const keyword = readRequiredText(body, PARAMS.keyword)
    const sourceResult = sourceIdsSchema.safeParse(recordOf(body)[PARAMS.sourceIds])
    const sourceIds = sourceResult.success ? sourceResult.data : undefined
    if (!sourceResult.success && recordOf(body)[PARAMS.sourceIds] !== undefined) {
      bodyBad(`body.${PARAMS.sourceIds} 需为 string[]`)
    }
    return {
      keyword,
      ...(sourceIds === undefined ? {} : { sourceIds }),
    }
  },
  exploreList: (body: Record<string, unknown> | null): { sourceId: string; kind: string } => ({
    sourceId: readRequiredText(body, PARAMS.sourceId),
    kind: readRequiredText(body, PARAMS.kind),
  }),
  auth: (
    body: Record<string, unknown> | null,
  ):
    | { mode: 'run-login' }
    | { mode: 'login-action'; name: string }
    | {
        mode: 'cookies'
        cookies: Record<string, string>
        headers?: Record<string, string>
        loginInfo?: Record<string, string>
      }
    | { mode: 'login-info'; loginInfo: Record<string, string> } => {
    const b = recordOf(body)
    if (b[BODY.runLogin] === true) return { mode: 'run-login' }
    const loginAction = b[BODY.loginAction]
    if (loginAction !== undefined) {
      if (typeof loginAction !== 'string' || loginAction.trim() === '') {
        bodyBad(`body.${BODY.loginAction} 需为非空 string`)
      }
      return { mode: 'login-action', name: loginAction }
    }
    const cookies = authBody.safeParse(b)
    if (cookies.success) {
      const data = cookies.data
      const headers = data[BODY.headers]
      const loginInfoValue = data[BODY.loginInfo]
      return {
        mode: 'cookies',
        cookies: data[BODY.cookies],
        ...(headers === undefined ? {} : { headers }),
        ...(loginInfoValue === undefined ? {} : { loginInfo: loginInfoValue }),
      }
    }
    const loginInfo = authLoginInfoBody.safeParse(b)
    if (loginInfo.success) return { mode: 'login-info', loginInfo: loginInfo.data[BODY.loginInfo] }
    bodyBad(
      `body 需为 { runLogin: true } | { loginAction: string } | { loginInfo: Record<string,string> } | { cookies: Record<string,string>, headers?: Record<string,string>, loginInfo?: Record<string,string> }`,
    )
  },
  shelfPut: (body: Record<string, unknown> | null): ShelfPutFields => {
    const b = recordOf(body)
    const patch = b[BODY.patch]
    const progress = progressBody.safeParse(b[BODY.progress])
    const listen = listenBody.safeParse(b[BODY.listen])
    return {
      meta: pickShelfMeta(b),
      patch:
        patch !== null && typeof patch === 'object' && !Array.isArray(patch)
          ? pickShelfMeta(patch as Record<string, unknown>)
          : null,
      progress: progress.success ? progress.data : null,
      listen: listen.success ? listen.data : null,
    }
  },
  ttsSynthesize: (body: Record<string, unknown> | null): SynthesisRequest => {
    const engineId = readRequiredText(body, BODY.engineId)
    const text = readRequiredText(body, BODY.text)
    const parsed = parse(synthesizeBody, body, `body.${BODY.rate} 需为有限 number`)
    const voice = parsed[BODY.voice]
    const instruction = parsed[BODY.instruction]
    const fallbackVoice = parsed[BODY.fallbackVoice]
    const speakerId = parsed[BODY.speakerId]
    return {
      engineId,
      text,
      rate: parsed[BODY.rate],
      ...(voice === undefined ? {} : { voice }),
      ...(instruction === undefined ? {} : { instruction }),
      ...(fallbackVoice === undefined ? {} : { fallbackVoice }),
      ...(speakerId === undefined ? {} : { speakerId }),
    }
  },
  ttsEnginesImport: (body: Record<string, unknown> | null): { json: string } | { url: string } => {
    const parsed = parse(engineImportBody, body, `body 需恰带 ${BODY.json} 或 ${PARAMS.url} 之一`)
    const json = parsed[BODY.json]
    const url = parsed[PARAMS.url]
    if (json !== undefined) {
      if (json.trim() === '') bodyBad(`body.${BODY.json} 需为非空 string`)
      return { json }
    }
    if (url === undefined || !/^https?:\/\//i.test(url.trim())) bodyBad(`body.${PARAMS.url} 需为 http(s) 地址`)
    return { url }
  },
  ttsEnginePut: (body: Record<string, unknown> | null): TtsEngineInput => {
    const parsed = parse(enginePutBody, body, `body.${PARAMS.name} 与 ${PARAMS.url} 需为非空 string`)
    const name = parsed[PARAMS.name]
    const url = parsed[PARAMS.url]
    if (name.trim() === '') bodyBad(`缺 body 字段 ${PARAMS.name}`)
    if (url.trim() === '') bodyBad(`缺 body 字段 ${PARAMS.url}`)
    const raw = parsed as Record<string, unknown>
    const textFields: Partial<Record<(typeof TTS_ENGINE_TEXT_FIELDS)[number], string>> = {}
    for (const field of TTS_ENGINE_TEXT_FIELDS) {
      const value = raw[BODY[field]]
      if (typeof value === 'string') textFields[field] = value
    }
    const voices = parsed[BODY.voices]
    const rawAuth = parsed[BODY.auth]
    const authHeaders = rawAuth?.[BODY.headers]
    const authLoginInfo = rawAuth?.[BODY.loginInfo]
    const auth =
      rawAuth === undefined
        ? undefined
        : {
            cookies: rawAuth[BODY.cookies],
            ...(authHeaders === undefined ? {} : { headers: authHeaders }),
            ...(authLoginInfo === undefined ? {} : { loginInfo: authLoginInfo }),
          }
    return {
      name,
      url,
      ...textFields,
      ...(voices === undefined ? {} : { voices }),
      ...(auth === undefined ? {} : { auth }),
    }
  },
  ttsCastPut: (body: Record<string, unknown> | null): TtsCastPutBody => {
    const parsed = parse(castPutBody, body, `body.${PARAMS.bookKey} 与 ${PARAMS.engine} 需为非空 string`)
    const mode = readableMode(parsed[PARAMS.mode])
    const lock = parsed[BODY.voiceLock]
    const narratorVoiceId = parsed[BODY.narratorVoiceId]
    if (lock !== undefined) {
      if (forbiddenKey(lock[BODY.entityId])) bodyBad(`body.${BODY.voiceLock}.${BODY.entityId} 需为非空合法 string`)
    }
    return {
      bookKey: parsed[PARAMS.bookKey],
      engine: parsed[PARAMS.engine],
      ...(narratorVoiceId === undefined ? {} : { narratorVoiceId }),
      ...(mode === undefined ? {} : { mode }),
      ...(lock === undefined ? {} : { voiceLock: { entityId: lock[BODY.entityId], voiceId: lock[BODY.voiceId] } }),
    }
  },
  ttsCastConstraint: (body: Record<string, unknown> | null): TtsCastConstraintBody => {
    const parsed = parse(constraintBody, body, `body.${BODY.action} 需为 add / remove`)
    const { action } = parsed
    if (action === 'remove') {
      const constraintId = parsed[BODY.constraintId]
      if (constraintId === undefined || constraintId.trim() === '') bodyBad(`缺 body 字段 ${BODY.constraintId}`)
      return {
        bookKey: parsed[PARAMS.bookKey],
        engine: parsed[PARAMS.engine],
        action,
        constraintId,
      }
    }
    const constraint = parsed[BODY.constraint]
    if (constraint === undefined) bodyBad(`body.${BODY.constraint} 需为 { ${PARAMS.kind}, ${BODY.a}, … }`)
    const other = constraint[BODY.b]
    const value = constraint[BODY.value]
    for (const [field, forbidden] of [
      [BODY.a, constraint[BODY.a]],
      [BODY.b, other],
      [BODY.value, value],
    ] as const) {
      if (forbiddenKey(forbidden)) bodyBad(`body.${BODY.constraint}.${field} 含非法键名`)
    }
    if (constraint[PARAMS.kind] === 'gender' && value !== 'male' && value !== 'female' && value !== 'unknown') {
      bodyBad(`body.${BODY.constraint}.${BODY.value} 需为 male / female / unknown`)
    }
    const constraintId = parsed[BODY.constraintId]
    const chapterIndex = constraint[BODY.chapterIndex]
    const fragmentId = constraint[BODY.fragmentId]
    return {
      bookKey: parsed[PARAMS.bookKey],
      engine: parsed[PARAMS.engine],
      action,
      ...(constraintId === undefined || constraintId.trim() === '' ? {} : { constraintId }),
      constraint: {
        kind: constraint[PARAMS.kind],
        a: constraint[BODY.a],
        ...(other === undefined ? {} : { b: other }),
        ...(value === undefined ? {} : { value }),
        ...(chapterIndex === undefined ? {} : { chapterIndex }),
        ...(fragmentId === undefined ? {} : { fragmentId }),
      } satisfies TtsCastConstraintInput,
    }
  },
  ttsDramaExport: (body: Record<string, unknown> | null): TtsDramaExportStartBody => {
    const parsed = parse(dramaExportBody, body, `body.${PARAMS.chapter} 需为非负整数`)
    const mode = readableMode(parsed[PARAMS.mode])
    const voice = parsed[PARAMS.voice]
    return {
      bookKey: parsed[PARAMS.bookKey],
      chapterIndex: parsed[PARAMS.chapter],
      engineId: parsed[PARAMS.engine],
      ...(voice === undefined ? {} : { voice }),
      ...(mode === undefined ? {} : { mode }),
    }
  },
  ttsCastOrganize: (body: Record<string, unknown> | null): TtsCastOrganizeBody => {
    const parsed = parse(castOrganizeBody, body, `body.${BODY.chapterIndex} 需为非负整数`)
    const chapterIndex = parsed[BODY.chapterIndex]
    return {
      bookKey: parsed[PARAMS.bookKey],
      engine: parsed[PARAMS.engine],
      ...(chapterIndex === undefined ? {} : { chapterIndex }),
    }
  },
} as const
