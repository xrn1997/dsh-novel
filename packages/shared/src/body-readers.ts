/**
 * 写路由 body 的读口（Node 半唯一入口）：用 `zod` 做形状校验，再映射成 wire 类型。
 *
 * 与 `wire-bodies.ts` 成对读：`readBodies.x(bodies.x(v))` 必须原样回 v（wire-builders 测试逐条钉）。
 * 本文件只在 Node 半被 `packages/server/src/api/dispatch.ts` import；浏览器半只消费 `wire-bodies.ts` 的构造器，
 * 因此 `zod` 不会进客户端 bundle，`wire` 值形状模块也继续保持零外部运行时依赖。
 */
import { z } from 'zod'
import { BODY, bodyBad, readTtsVoices } from './wire-body-shape.js'
import type { ImportFileBody, ShelfPutFields, TtsCastConstraintBody, TtsCastPutBody } from './wire-body-shape.js'
import {
  CAPABILITY_PATCH_KEYS,
  TTS_ENGINE_TEXT_FIELDS,
  TTS_VOICE_AGE_GROUPS,
  TTS_VOICE_GENDERS,
  TTS_VOICE_LANGUAGES,
  isTtsMode,
  pickShelfMeta,
} from './wire-values.js'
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

/** 可选 jobId 位（续页 / 取消整章导出）：不带 body 或空对象 = 缺省（走旧口径）；带了就必须是非空串。 */
const optionalJobId = (body: Record<string, unknown> | null): { jobId?: string } => {
  const b = recordOf(body)
  return Object.hasOwn(b, BODY.jobId) ? { jobId: readRequiredText(b, BODY.jobId) } : {}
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

const shelfIndex = z.int().nonnegative()
const progressBody = z.object({ [BODY.chapterIndex]: shelfIndex, [BODY.offsetRatio]: finiteNumber })
const nullableText = z.union([z.string(), z.null()])
const listenBody = z.object({
  [BODY.chapterIndex]: shelfIndex,
  [BODY.paragraphIndex]: shelfIndex,
  [BODY.engineId]: nullableText,
  [BODY.voice]: nullableText,
  [BODY.rate]: finiteNumber,
  [BODY.volume]: finiteNumber,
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

// 音频目录声明的值域住 wire（`TTS_VOICE_*`）：写口不收域外值，落盘读口按同一份表投影。
const engineVoiceBody = z.object({
  id: z.string().trim().min(1),
  name: z.string().trim().min(1),
  language: z.enum(TTS_VOICE_LANGUAGES).optional(),
  gender: z.enum(TTS_VOICE_GENDERS).optional(),
  ageGroup: z.enum(TTS_VOICE_AGE_GROUPS).optional(),
})

const enginePutBody = z.object({
  [PARAMS.name]: z.string(),
  [PARAMS.url]: z.string(),
  ...Object.fromEntries(TTS_ENGINE_TEXT_FIELDS.map((field) => [BODY[field], z.string().optional()])),
  [BODY.voices]: z.array(engineVoiceBody).optional(),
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

const constraintInput = z.discriminatedUnion(PARAMS.kind, [
  z.strictObject({ [PARAMS.kind]: z.enum(['alias', 'not-same']), [BODY.a]: trimmableText, [BODY.b]: trimmableText }),
  z.strictObject({
    [PARAMS.kind]: z.literal('gender'),
    [BODY.a]: trimmableText,
    [BODY.value]: z.enum(['male', 'female', 'unknown'], { error: '需为 male / female / unknown' }),
  }),
  z.strictObject({
    [PARAMS.kind]: z.literal('speaker-override'),
    [BODY.a]: trimmableText,
    [BODY.value]: trimmableText,
    [BODY.chapterIndex]: z.number().int().nonnegative(),
    [BODY.fragmentId]: trimmableText,
  }),
  z.strictObject({ [PARAMS.kind]: z.literal('exclude-entity'), [BODY.a]: trimmableText }),
])
const castTarget = { [PARAMS.bookKey]: trimmableText, [PARAMS.engine]: trimmableText }
const constraintBody = z.discriminatedUnion(BODY.action, [
  z.strictObject({
    ...castTarget,
    [BODY.action]: z.literal('add'),
    [BODY.constraintId]: trimmableText.optional(),
    [BODY.constraint]: constraintInput,
  }),
  z.strictObject({ ...castTarget, [BODY.action]: z.literal('remove'), [BODY.constraintId]: trimmableText }),
])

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

/** 构造器与读口成对往返由 wire-builders 测试钉住。 */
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
  jobCancel: (body: Record<string, unknown> | null): { jobId: string } => ({
    jobId: readRequiredText(body, BODY.jobId),
  }),
  exploreList: (body: Record<string, unknown> | null): { sourceId: string; kind: string } => ({
    sourceId: readRequiredText(body, PARAMS.sourceId),
    kind: readRequiredText(body, PARAMS.kind),
  }),
  /** 分类轮次续页：旧调用方不带 body（或空对象）= 续当前这一轮；带了 jobId 就必须是非空串。 */
  exploreMore: (body: Record<string, unknown> | null): { jobId?: string } => optionalJobId(body),
  /** 停止分类轮次指定的那一批：jobId 与 batch（正整数）都必填。 */
  exploreCancel: (body: Record<string, unknown> | null): { jobId: string; batch: number } => {
    const jobId = readRequiredText(body, BODY.jobId)
    const result = z.number().int().positive().safeParse(recordOf(body)[BODY.batch])
    if (!result.success) bodyBad(`body.${BODY.batch} 需为正整数`)
    return { jobId, batch: result.data }
  },
  /** 取消整章导出：旧调用方不带 body（或空对象）= 取消当前那份；带 jobId 时只取消那一份。 */
  dramaExportCancel: (body: Record<string, unknown> | null): { jobId?: string } => optionalJobId(body),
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
    const hasCookies = Object.hasOwn(b, BODY.cookies)
    const modes = [BODY.runLogin, BODY.loginAction, BODY.cookies, ...(hasCookies ? [] : [BODY.loginInfo])]
    if (modes.filter((key) => Object.hasOwn(b, key)).length > 1) bodyBad('body 不能混用多种登录操作')
    if (!hasCookies && Object.hasOwn(b, BODY.headers)) bodyBad('body.headers 需与 cookies 一起提供')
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
    if (!hasCookies && loginInfo.success) return { mode: 'login-info', loginInfo: loginInfo.data[BODY.loginInfo] }
    bodyBad(
      `body 需为 { runLogin: true } | { loginAction: string } | { loginInfo: Record<string,string> } | { cookies: Record<string,string>, headers?: Record<string,string>, loginInfo?: Record<string,string> }`,
    )
  },
  shelfPut: (body: Record<string, unknown> | null): ShelfPutFields => {
    const b = recordOf(body)
    const actions = [PARAMS.title, BODY.patch, BODY.progress, BODY.listen].filter((key) => Object.hasOwn(b, key))
    if (actions.length > 1) bodyBad('body 不能混用多种书架操作')
    switch (actions[0]) {
      case PARAMS.title: {
        const meta = pickShelfMeta(b)
        if (!meta.title?.trim()) bodyBad('body.title 需为非空 string')
        return { kind: 'add', meta: { ...meta, title: meta.title } }
      }
      case BODY.patch: {
        const patch = pickShelfMeta(
          parse(z.object({ [BODY.patch]: z.record(z.string(), z.unknown()) }), b, '缺 patch').patch,
        )
        if (Object.keys(patch).length === 0) bodyBad('body.patch 需带书目字段')
        return { kind: 'patch', patch }
      }
      case BODY.progress:
        return { kind: 'progress', ...parse(z.object({ [BODY.progress]: progressBody }), b, '缺 progress') }
      case BODY.listen:
        return { kind: 'listen', ...parse(z.object({ [BODY.listen]: listenBody }), b, '缺 listen') }
      default:
        bodyBad(
          `body 需带 ${PARAMS.title}（加书）/ ${BODY.patch}（打补丁）/ ${BODY.progress}:{${BODY.chapterIndex},${BODY.offsetRatio}}（更新进度）/ ${BODY.listen}:{${BODY.chapterIndex},${BODY.paragraphIndex},${BODY.engineId},${BODY.voice},${BODY.rate},${BODY.volume}}（存听书位置）`,
        )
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
    // zod 管「域外值 400」，投影仍走 `readTtsVoices` 这一处：写口与落盘读口不能各有一套字段集。
    const voices = readTtsVoices(parsed[BODY.voices])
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
    if (parsed.action === 'remove') return parsed
    const { constraint, constraintId } = parsed
    for (const [field, value] of Object.entries(constraint)) {
      if (typeof value === 'string' && forbiddenKey(value)) bodyBad(`body.${BODY.constraint}.${field} 含非法键名`)
    }
    return {
      bookKey: parsed.bookKey,
      engine: parsed.engine,
      action: 'add',
      constraint,
      ...(constraintId === undefined ? {} : { constraintId }),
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
