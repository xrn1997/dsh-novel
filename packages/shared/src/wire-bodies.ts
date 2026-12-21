/** 写路由 body 的构造器（浏览器半唯一出口）：与 Node 半的 `body-readers.ts`（zod）成对读。 */
import { BODY } from './wire-body-shape.js'
import type { ImportFileBody, TtsCastConstraintBody, TtsCastPutBody } from './wire-body-shape.js'
import { CAPABILITY_PATCH_KEYS, TTS_ENGINE_TEXT_FIELDS, pickShelfMeta } from './wire-values.js'
import type {
  ListenState,
  ShelfMetaPatch,
  SourceCapabilityPatch,
  SynthesisRequest,
  TtsCastOrganizeBody,
  TtsDramaExportStartBody,
  TtsEngineInput,
} from './wire-values.js'
import { PARAMS } from './wire-routes.js'

export const bodies = {
  import: (files: ImportFileBody[]): Record<string, unknown> => ({ [BODY.files]: files }),
  ids: (ids: string[]): Record<string, unknown> => ({ [BODY.ids]: ids }),
  keys: (keys: string[]): Record<string, unknown> => ({ [BODY.keys]: keys }),
  enabled: (enabled: boolean): Record<string, unknown> => ({ [BODY.enabled]: enabled }),
  aiSearch: (aiSearch: boolean): Record<string, unknown> => ({ [BODY.aiSearch]: aiSearch }),
  /** 能力授权：只落给了的位（缺席 = 不改），与授权路由的合并语义同一口径；键集归 `CAPABILITY_PATCH_KEYS` */
  sourceCapabilities: (p: SourceCapabilityPatch): Record<string, unknown> =>
    Object.fromEntries(CAPABILITY_PATCH_KEYS.flatMap((key) => (p[key] === undefined ? [] : [[BODY[key], p[key]]]))),
  batchEnabled: (ids: string[], enabled: boolean): Record<string, unknown> => ({
    [BODY.ids]: ids,
    [BODY.enabled]: enabled,
  }),
  batchAiSearch: (ids: string[], aiSearch: boolean): Record<string, unknown> => ({
    [BODY.ids]: ids,
    [BODY.aiSearch]: aiSearch,
  }),
  searchJob: (keyword: string, sourceIds?: string[]): Record<string, unknown> => ({
    [PARAMS.keyword]: keyword,
    ...(sourceIds === undefined ? {} : { [PARAMS.sourceIds]: sourceIds }),
  }),
  /** 停止指定任务：搜索 / 书城 / 书源任务的取消路由共用这一个体形状。 */
  jobCancel: (jobId: string): Record<string, unknown> => ({ [BODY.jobId]: jobId }),
  exploreList: (sourceId: string, kind: string): Record<string, unknown> => ({
    [PARAMS.sourceId]: sourceId,
    [PARAMS.kind]: kind,
  }),
  /** 分类轮次续页：指明续的是哪一轮——换轮后迟到的续页不得推进新轮。 */
  exploreMore: (jobId: string): Record<string, unknown> => ({ [BODY.jobId]: jobId }),
  /** 停止分类轮次指定的那一批：`batch` 是快照里的批次号，重试沿用同一轮 id，只有它分得开新旧批。 */
  exploreCancel: (jobId: string, batch: number): Record<string, unknown> => ({
    [BODY.jobId]: jobId,
    [BODY.batch]: batch,
  }),
  /** 取消整章导出：带 `jobId` 只取消那一份；缺席 = 取消当前那份（兼容旧调用方）。 */
  dramaExportCancel: (jobId?: string): Record<string, unknown> => (jobId === undefined ? {} : { [BODY.jobId]: jobId }),
  runLogin: (): Record<string, unknown> => ({ [BODY.runLogin]: true }),
  loginAction: (name: string): Record<string, unknown> => ({ [BODY.loginAction]: name }),
  authCookies: (
    cookies: Record<string, string>,
    headers?: Record<string, string>,
    loginInfo?: Record<string, string>,
  ): Record<string, unknown> => ({
    [BODY.cookies]: cookies,
    ...(headers === undefined ? {} : { [BODY.headers]: headers }),
    ...(loginInfo === undefined ? {} : { [BODY.loginInfo]: loginInfo }),
  }),
  authLoginInfo: (loginInfo: Record<string, string>): Record<string, unknown> => ({ [BODY.loginInfo]: loginInfo }),
  /** ① title 形态=加书。字段集只由 `SHELF_META` 决定（调用方交命中 + sourceId，认不出的键由 `pickShelfMeta` 整键丢）；
   *  入参与门面 `shelfAdd` 同一张表的两端。null/undefined 一律缺键（`{...existing, ...input}` 下 `: undefined` 会抹掉
   *  已有元数据）；sourceId/title 必填后写，断言只剥类型面的可空。
   */
  shelfAdd: (
    sourceId: string,
    meta: ShelfMetaPatch & { title: string },
  ): { sourceId: string; title: string } & Record<string, string | number> => {
    const picked = pickShelfMeta({ ...meta, sourceId }) as Record<string, string | number>
    return { ...picked, sourceId, title: meta.title }
  },
  /** ② progress 形态=更新进度（值域门与缺席抛 `BookNotOnShelfError` 归门面；400 与文案归 dispatch 的 `shelfUpdate`）。 */
  shelfProgress: (chapterIndex: number, offsetRatio: number): Record<string, unknown> => ({
    [BODY.progress]: { [BODY.chapterIndex]: chapterIndex, [BODY.offsetRatio]: offsetRatio },
  }),
  /** ③ listen 形态=存听书位置（单对象入参：六个字段同属一条记录）。值域门与缺席归门面 `shelfSaveListen`；
   *  400 与文案归 `shelfUpdate`。 */
  shelfListen: (p: ListenState): Record<string, unknown> => ({
    [BODY.listen]: {
      [BODY.chapterIndex]: p.chapterIndex,
      [BODY.paragraphIndex]: p.paragraphIndex,
      [BODY.engineId]: p.engineId,
      [BODY.voice]: p.voice,
      [BODY.rate]: p.rate,
      [BODY.volume]: p.volume,
    },
  }),
  /** ④ patch 形态=对在架书打补丁：字段缺省/null 一律不出现在 body（缺席键保值——回写 totalChapters 只发一个字段）。取舍同走 `pickShelfMeta`。 */
  shelfPatch: (p: ShelfMetaPatch): Record<string, unknown> => ({ [BODY.patch]: pickShelfMeta(p) }),
  /** ⑤ 段合成：一段正文 + 引擎/音色/语速；`voice` 缺席 = 该源不用音色（不编「默认音色」替身）。
   *  三格只在调用方真给了时才落键（缺席即缺席，旧调用方与旧缓存键不受影响）。 */
  ttsSynthesize: (p: SynthesisRequest): Record<string, unknown> => ({
    [BODY.engineId]: p.engineId,
    [BODY.text]: p.text,
    [BODY.rate]: p.rate,
    ...(p.voice === undefined ? {} : { [BODY.voice]: p.voice }),
    ...(p.instruction === undefined ? {} : { [BODY.instruction]: p.instruction }),
    ...(p.fallbackVoice === undefined ? {} : { [BODY.fallbackVoice]: p.fallbackVoice }),
    ...(p.speakerId === undefined ? {} : { [BODY.speakerId]: p.speakerId }),
  }),
  /** ⑥ 引擎订阅导入：两条来路恰写一位；「恰一」的裁决归读口，构造器只落位在场的那位。 */
  ttsEnginesImport: (p: { json?: string; url?: string }): Record<string, unknown> => ({
    ...(p.json === undefined ? {} : { [BODY.json]: p.json }),
    ...(p.url === undefined ? {} : { [PARAMS.url]: p.url }),
  }),
  /** ⑦ 引擎新增/更新 body：可编辑字段原样落位。id 不在 body（身份/路径参数）；注册表盖章的位也不进写口；`auth` 只写，
   *  投影读不回来；三个文本位按 `TTS_ENGINE_TEXT_FIELDS` 派生；`voices` 在场才带。 */
  ttsEnginePut: (p: TtsEngineInput): Record<string, unknown> => ({
    [PARAMS.name]: p.name,
    [PARAMS.url]: p.url,
    ...Object.fromEntries(
      TTS_ENGINE_TEXT_FIELDS.filter((field) => p[field] !== undefined).map((field) => [BODY[field], p[field]] as const),
    ),
    ...(p.voices === undefined ? {} : { [BODY.voices]: p.voices }),
    ...(p.auth === undefined
      ? {}
      : {
          [BODY.auth]: {
            [BODY.cookies]: p.auth.cookies,
            ...(p.auth.headers === undefined ? {} : { [BODY.headers]: p.auth.headers }),
            ...(p.auth.loginInfo === undefined ? {} : { [BODY.loginInfo]: p.auth.loginInfo }),
          },
        }),
  }),
  /** ⑧ 选角写口：书/引擎必填；其余可空位缺席即不落键（PUT 只改给了的字段）。 */
  ttsCastPut: (p: TtsCastPutBody): Record<string, unknown> => ({
    [PARAMS.bookKey]: p.bookKey,
    [PARAMS.engine]: p.engine,
    ...(p.narratorVoiceId === undefined ? {} : { [BODY.narratorVoiceId]: p.narratorVoiceId }),
    ...(p.mode === undefined ? {} : { [PARAMS.mode]: p.mode }),
    ...(p.voiceLock === undefined
      ? {}
      : {
          [BODY.voiceLock]: {
            [BODY.entityId]: p.voiceLock.entityId,
            [BODY.voiceId]: p.voiceLock.voiceId,
          },
        }),
  }),
  /** ⑨ 纠错账写口：add / remove 各落各的键；`constraint` 内部的键名只住 `BODY`。 */
  ttsCastConstraint: (p: TtsCastConstraintBody): Record<string, unknown> => ({
    [PARAMS.bookKey]: p.bookKey,
    [PARAMS.engine]: p.engine,
    [BODY.action]: p.action,
    ...(p.constraintId === undefined ? {} : { [BODY.constraintId]: p.constraintId }),
    ...(p.action === 'add' ? { [BODY.constraint]: { ...p.constraint } } : {}),
  }),
  /** ⑩ 整章有声剧导出：书/章/引擎必填；旁白音色与模式缺席即不落键（由门面取书级偏好/缺省）。 */
  ttsDramaExport: (p: TtsDramaExportStartBody): Record<string, unknown> => ({
    [PARAMS.bookKey]: p.bookKey,
    [PARAMS.chapter]: p.chapterIndex,
    [PARAMS.engine]: p.engineId,
    ...(p.voice === undefined ? {} : { [PARAMS.voice]: p.voice }),
    ...(p.mode === undefined ? {} : { [PARAMS.mode]: p.mode }),
  }),
  /** ⑪ AI 整理演员表：书与引擎必填；可选指定参考章号。 */
  ttsCastOrganize: (p: TtsCastOrganizeBody): Record<string, unknown> => ({
    [PARAMS.bookKey]: p.bookKey,
    [PARAMS.engine]: p.engine,
    ...(p.chapterIndex === undefined ? {} : { [BODY.chapterIndex]: p.chapterIndex }),
  }),
} as const
