import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { UnsupportedRuleError } from '@dsh-novel/engine/errors.js'
import { InvalidRequestError } from '../http/errors.js'
import { log } from '../http/log.js'
import { PERSIST_WINDOW_MS, createDebouncedWriter, readJson } from '../cache/storage.js'
import { CredentialStoreReadOnlyError, parseAuth } from '../cache/vault.js'
import type { SecretVault } from '../cache/vault.js'
import type { HttpTtsEngine, SourceAuth } from '../types.js'
import { TTS_ENGINE_TEXT_FIELDS, isReservedTtsEngineId, readTtsVoices } from '@dsh-novel/shared/wire.js'
import type {
  TtsEngineImportReceipt,
  TtsEngineInput,
  TtsEnginePublic,
  TtsEngineTextField,
} from '@dsh-novel/shared/wire.js'

/**
 * 朗读引擎注册表（legado HttpTTS 订阅）：`tts-engines.json` 常驻内存镜像，写盘走防抖合并（与 Shelf/SourceRegistry 同一份 writer 合同）。
 * 凭据（auth）只落盘、只经 `get` 交服务内部；对外一律 `list` / `put` 的投影。落盘是内部事务——公开写动词只经私有 `edit` 排写。
 */

/** 两向可赋值 = 这两个形状是同一件事的两半。wire 不能 type-import services（layering 门），所以「公开投影 = 实体剥 auth +
 *  hasAuth」「凭据入参 = SourceAuth 的三个可录入键」这份绑定只能住这里：任一边改字段而漏改另一边，tsc 当场红。 */
type Eq<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
type Assert<T extends true> = T
type _PublicIsEntityMinusAuth = Assert<Eq<TtsEnginePublic, Omit<HttpTtsEngine, 'auth'> & { hasAuth: boolean }>>
type _InputAuthIsSourceAuthSlice = Assert<
  Eq<NonNullable<TtsEngineInput['auth']>, Pick<SourceAuth, 'cookies' | 'headers' | 'loginInfo'>>
>
export type { _PublicIsEntityMinusAuth, _InputAuthIsSourceAuthSlice }

/** 与静态兄弟路由段重名的 id（只在这一层有冲突）：静态优先于参数，`POST tts/engines/import` 先于 `tts/engines/:id` 命中——
 *  id 恰为 `import` 的引擎能创建，但 PUT/DELETE 永远落 405。收下它等于造一条管理面够不着的记录，故在导入与注册入口拒掉；
 *  id 只是前缀相同（如 `http:import`）不受影响。 */
const RESERVED_ENGINE_IDS: readonly string[] = ['import']

/** 导入回执里回显的原始条目上限：整条回显等于把 header / loginInfo 里的凭据与超长 jsLib 抄给调用方（200 与 tts-request 段级定位同耐心）。 */
const RECEIPT_RAW_LIMIT = 200

/** 回执里的「坏的是哪一条」：只投影可定位身份（index 由回执项自带，这里给 id / name），不整条回显——URL 查询串也可能带凭据。 */
function locatableRawOf(raw: unknown): string {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    const kind = raw === null ? 'null' : Array.isArray(raw) ? 'array' : typeof raw
    return JSON.stringify({ kind })
  }
  const obj = raw as Record<string, unknown>
  const out: Record<string, string | number> = {}
  const id = obj.id
  if (typeof id === 'string') out.id = id
  else if (typeof id === 'number' && Number.isFinite(id)) out.id = id
  const name = obj.name
  if (typeof name === 'string') out.name = name
  return JSON.stringify(out).slice(0, RECEIPT_RAW_LIMIT)
}

/** 实体里由 `put` 入参决定的可编辑字段（其余是身份 id 与注册表盖章的 lastUpdateTime）。`voices` 不进这张表：它是「缺席 = 保留」的特例，落位单走 `upsert`。 */
type EditableFields = Omit<TtsEngineInput, 'name' | 'url' | 'auth' | 'voices'>

/** 文本位的落位判据（**单点**：put 的编辑字段与导入条共用）：非空 string 才建键——空串与类型不符都按缺席。 */
function textFieldOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

/** 文本位落位（put 的可编辑字段与导入条共用）：非空才建键。更新时**整体替换**：本次入参缺席的
 *  可编辑键 = 从记录上删掉（否则 jsLib / header 永远删不掉）。 */
function textFieldsOf(obj: Record<string, unknown>): Partial<Record<TtsEngineTextField, string>> {
  const out: Partial<Record<TtsEngineTextField, string>> = {}
  for (const key of TTS_ENGINE_TEXT_FIELDS) {
    const value = textFieldOf(obj[key])
    if (value !== undefined) out[key] = value
  }
  return out
}

/** put 的落位面与导入条同形：`TtsEngineInput` 结构上就是 record。 */
function editableFieldsOf(input: TtsEngineInput): EditableFields {
  return textFieldsOf({ ...input })
}

/** 解析期抛错的段级定位：类型直接从 `UnsupportedRuleError` 的入参派生，不另抄一份形状。 */
type Where = ConstructorParameters<typeof UnsupportedRuleError>[1]

/** 导入条的 id：自带（legado 数字 id 也收，转 string）→ 用；缺失/空 → `http:<uuid>`，同一订阅重复导入因此自然按更新算。
 *  保留命名空间（`builtin:` / 浏览器直出 / 宿主服务）在解析期抛，由 `importJson` 只剪那一条——合成面按这些身份分流，
 *  收下等于造一行「清单里可用、合成必失败」的幽灵源。与静态路由段重名的 id 同样解析期抛，半径 = 该条。 */
function engineIdOf(obj: Record<string, unknown>, where: Where): string {
  const raw = obj.id
  const taken =
    typeof raw === 'string' ? raw.trim() : typeof raw === 'number' && Number.isFinite(raw) ? String(raw) : ''
  if (taken !== '' && isReservedTtsEngineId(taken)) {
    // 回执会发出去：超长的非法 id 同样按回显上限截断，不另开一条无上限的出口。
    throw new UnsupportedRuleError(
      `朗读引擎条目的 id 是保留命名空间（内置 / 浏览器直出 / 宿主服务）：${taken.slice(0, RECEIPT_RAW_LIMIT)}`,
      where,
    )
  }
  if (taken !== '' && RESERVED_ENGINE_IDS.includes(taken)) {
    throw new UnsupportedRuleError(
      `朗读引擎条目的 id 与静态路由段重名（改 / 删路由永远到不了这条记录）：${taken}`,
      where,
    )
  }
  if (taken !== '') return taken
  return `http:${randomUUID()}`
}

/** 对外投影：显式字段组装，**剥 auth**、只给 `hasAuth` 一个布尔位（与 `SourceRegistry.toPublic` 同口径；按需建键）。TTS 没有登录面，故不投 authExpired。 */
function toPublic(e: HttpTtsEngine): TtsEnginePublic {
  const out: TtsEnginePublic = {
    id: e.id,
    name: e.name,
    url: e.url,
    ...(e.voices === undefined ? {} : { voices: e.voices }),
    ...(e.lastUpdateTime === undefined ? {} : { lastUpdateTime: e.lastUpdateTime }),
    hasAuth: e.auth !== undefined,
  }
  for (const field of TTS_ENGINE_TEXT_FIELDS) {
    const value = e[field]
    if (value !== undefined) out[field] = value
  }
  return out
}

/** 一条 legado HttpTTS 订阅 → 可入库形状。**认不出的形状在解析期抛**，由 `importJson` 按条剪除并记 failed；facet 取 `'rule'`
 *  （Facet 五面词汇里没有朗读面），`segmentRaw` 只留可定位身份——回执能看见坏的是哪条，又不把凭据与超长 jsLib 抄回去。 */
function parseImported(raw: unknown, segmentIndex: number): TtsEngineInput & { id: string } {
  const where = { facet: 'rule', segmentIndex, segmentRaw: locatableRawOf(raw) } as const
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new UnsupportedRuleError('朗读引擎条目必须是 JSON 对象', where)
  }
  const obj = raw as Record<string, unknown>
  const name = typeof obj.name === 'string' ? obj.name.trim() : ''
  if (name === '') throw new UnsupportedRuleError('朗读引擎条目缺 name（需为非空字符串）', where)
  const url = typeof obj.url === 'string' ? obj.url.trim() : ''
  if (url === '') throw new UnsupportedRuleError('朗读引擎条目缺 url（需为非空字符串）', where)
  const voices = readTtsVoices(obj.voices)
  return {
    id: engineIdOf(obj, where),
    name,
    url,
    ...textFieldsOf(obj),
    ...(voices === undefined ? {} : { voices }),
  }
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/** 两份 auth 的规范形比较：只比 parseAuth 认得的格，避免键序/多余键造成假分歧。 */
function sameAuth(a: SourceAuth, b: SourceAuth): boolean {
  return JSON.stringify(parseAuth(a).auth) === JSON.stringify(parseAuth(b).auth)
}

function sameAuthOrUndefined(a: SourceAuth | undefined, b: SourceAuth | undefined): boolean {
  if (a === undefined || b === undefined) return a === b
  return sameAuth(a, b)
}

/** `edit` 的提交计划：由写动词在配方外算好，提交阶段只看它。 */
interface EditPlan {
  /** 本次确实改动了凭据（或登出）：sync 失败必须回滚。 */
  required?: boolean
  /** 删除实体：业务写是提交点，之后的孤儿清理失败不回滚。 */
  entityDeletion?: boolean
  /** 本次登出的 legacy id：先强制业务写，再删 store。 */
  legacyDeletions?: ReadonlySet<string>
  /** 本次显式覆盖/清除的 id：仅在凭据变更或实体删除确认后清；no-op 写保留坏原文（与 sources 同口径）。 */
  clearUnparsed?: readonly string[]
}

export class TtsEngineRegistry {
  private readonly dir: string
  private readonly engines: HttpTtsEngine[]
  /** 凭据层：`list` / `get` 仍读内存里的 `auth`，只有落盘位置变了。缺席 = 旧口径（凭据内嵌 tts-engines.json）。 */
  private readonly vault: SecretVault | undefined
  /** 落盘调度只住 writer：注册表只排写（schedule）与等 flush，不持 timer、不自己写盘。 */
  private readonly writer: ReturnType<typeof createDebouncedWriter>
  /** 注册表级串行：配方同步跑，提交异步；撤销只在锁内发生。 */
  private editTail: Promise<unknown> = Promise.resolve()
  /** 卸载闸：插件卸载后旧实例不得再接受写入（与 SourceRegistry 同一纪律）。 */
  private disposed = false
  /** 加载时内嵌有效过的 id（会话级）：删除走「先确认业务写」的顺序。 */
  private readonly legacy = new Set<string>()
  /** 内嵌原文但无法解析的 id：内存不启用，写回时放回。 */
  private readonly unparsed = new Map<string, unknown>()
  /** 非空 = 注册表降级（`load` 失败的落点）：值是原因。半径的判据只此一处——门面的订阅动词
   *  按它抛具名错误，读面（list/get）照常给空，源清单因此只少订阅行、不整片停摆。 */
  readonly degradedReason?: string

  private constructor(dir: string, engines: HttpTtsEngine[], vault?: SecretVault, degradedReason?: string) {
    this.dir = dir
    this.engines = engines
    this.vault = vault
    // 引擎条目含登录态（auth）：与源清单同口径（0600 / 0700），损坏备份与隔离也走同一个 mode。
    this.writer = createDebouncedWriter(PERSIST_WINDOW_MS, { mode: 0o600, dirMode: 0o700 })
    if (degradedReason !== undefined) this.degradedReason = degradedReason
  }

  /** dir = novel 根；`tts-engines.json` **缺失** → 空表（首启常态）；**损坏**（语法错、顶层不是数组）→ 响亮失败，绝不折叠成
   *  空表（下一次 put 会把整文件覆盖成一条）。换降级注册表是装配处的裁决。解析成功后逐条校验：保留命名空间、重复 id、缺
   *  id/name/url 的行都剪除并点名（坏行半径 = 该行，好行照留）——源清单的承诺是「列出的源都在此刻可用」。 */
  static async load(dir: string, vault?: SecretVault): Promise<TtsEngineRegistry> {
    const parsed = await readJson<unknown>(path.join(dir, 'tts-engines.json'), [], undefined, { mode: 0o600 })
    if (!Array.isArray(parsed)) {
      throw new Error('tts-engines.json 顶层应为引擎订阅数组（读到的是其它 JSON 形状）')
    }
    const engines: HttpTtsEngine[] = []
    const seenIds = new Set<string>()
    const inlineAuth = new Map<string, unknown>()
    for (const row of parsed as unknown[]) {
      // 行的字段不设类型信任（手改文件塞什么都不奇怪）：只做「合成链能安全消费」的最低校验；这里是落盘读口，不是第二个导入解析器。
      if (row === null || typeof row !== 'object' || Array.isArray(row)) {
        log.warn('朗读引擎注册表剪掉非对象的条目')
        continue
      }
      const record = row as Record<string, unknown>
      const id = typeof record.id === 'string' ? record.id.trim() : ''
      if (id === '') {
        log.warn('朗读引擎注册表剪掉缺 id 的条目')
        continue
      }
      if (isReservedTtsEngineId(id)) {
        log.warn(`朗读引擎注册表剪掉保留命名空间的条目（保留 id 归内置 / 浏览器直出 / 宿主服务）：${id}`)
        continue
      }
      // 与静态兄弟路由段重名：写入口与导入都拒它，落盘读口也必须拒——手改留下的这一行就是一条「改不了删不掉」的幽灵记录。
      if (RESERVED_ENGINE_IDS.includes(id)) {
        log.warn(`朗读引擎注册表剪掉与静态路由段重名的条目（PUT / DELETE 会命中静态路由）：${id}`)
        continue
      }
      // 重复 id：半径同保留 id 的剪除——只剪后出现的那条并点名，先出现的那条照留。
      if (seenIds.has(id)) {
        log.warn(`朗读引擎注册表剪掉重复 id 的条目（保留先出现的那一条）：${id}`)
        continue
      }
      const name = typeof record.name === 'string' ? record.name.trim() : ''
      const url = typeof record.url === 'string' ? record.url.trim() : ''
      if (name === '' || url === '') {
        log.warn(`朗读引擎注册表剪掉缺 name / url 的条目：${id}`)
        continue
      }
      // 音色表与导入同一条判据：形状不符按缺席（整键不带），不让坏表把源清单带崩。
      const voices = readTtsVoices(record.voices)
      // 文本位也走导入那条判据（只收非空 string）：手改文件把 header 塞成 number，会让合成链在 `.trim()` 处炸成未分类 500。
      // 显式重组而非原样 spread：顺带丢掉本仓不支持的 legado 字段，与 importJson 的落盘口径一致。
      const engine: HttpTtsEngine = {
        id,
        name,
        url,
        ...textFieldsOf(record),
        // 空表与缺席同义：wire 的口径是「缺席 = 没有音色表」，而有 `[]` 会在界面渲染一行选不出东西的假控件；与 `upsert` 的「空数组 = 清掉」同口径。
        ...(voices === undefined || voices.length === 0 ? {} : { voices }),
      }
      // 凭据延后到全部行读完后统一处理（store 有值即权威；内嵌只作种子）。
      if (record.auth !== undefined) inlineAuth.set(id, record.auth)
      if (typeof record.lastUpdateTime === 'number') engine.lastUpdateTime = record.lastUpdateTime
      seenIds.add(id)
      engines.push(engine)
    }
    /* 凭据：store 有已确认条目即权威；内嵌只作种子；坏内嵌保留原文但不启用。
       先确认 store 写成，再重写清单剥 auth；失败只降级为继续内嵌，下次 edit/启动重试。 */
    const live = new Map<string, SourceAuth | undefined>()
    const legacy = new Set<string>()
    const unparsed = new Map<string, unknown>()
    let hadInline = false
    let changed = false
    for (const engine of engines) {
      const rawAuth = inlineAuth.get(engine.id)
      if (rawAuth === undefined) {
        const stored = vault?.get('tts-engine', engine.id)
        if (stored !== undefined) engine.auth = stored
        live.set(engine.id, stored)
        continue
      }
      hadInline = true
      const { auth, issues } = parseAuth(rawAuth)
      if (issues.length > 0) {
        log.warn(
          `朗读引擎 ${engine.id} 的登录态字段无法识别（坏格已剪除；无可用 auth 时保留原文）：${issues.join('；')}`,
        )
      }
      if (auth === undefined) {
        const stored = vault?.get('tts-engine', engine.id)
        if (stored !== undefined) {
          engine.auth = stored
          live.set(engine.id, stored)
          changed = true
        } else {
          unparsed.set(engine.id, rawAuth)
          live.set(engine.id, undefined)
        }
        continue
      }
      legacy.add(engine.id)
      const stored = vault?.get('tts-engine', engine.id)
      if (stored !== undefined) {
        if (!sameAuth(stored, auth)) {
          log.warn(`朗读引擎 ${engine.id} 的登录态在业务清单与凭据文件不一致（以凭据文件为准）`)
        }
        engine.auth = stored
        live.set(engine.id, stored)
        changed = true
      } else {
        engine.auth = auth
        live.set(engine.id, auth)
      }
    }
    if (vault !== undefined && !vault.readOnly) {
      try {
        await vault.sync('tts-engine', live)
        if (hadInline) changed = true
      } catch (e) {
        log.error('朗读引擎凭据同步失败：tts-engines.json 继续内嵌 auth，下次 edit/启动重试', e)
      }
    }
    const reg = new TtsEngineRegistry(dir, engines, vault)
    for (const id of legacy) reg.legacy.add(id)
    for (const [id, raw] of unparsed) reg.unparsed.set(id, raw)
    if (changed) {
      await reg.scheduleWrite()
      await reg.writer
        .flush(reg.file)
        .catch((e: unknown) => log.error('tts-engines.json 凭据重写失败：本次继续内嵌 auth，下次启动重试', e))
    }
    return reg
  }

  /** 降级注册表：`load` 失败时的落点——空表 + 原因，读面照常（不炸、不冒充有数据）；半径的判据只写一份，由门面的订阅动词按 `degradedReason` 抛错。 */
  static degraded(dir: string, reason: string): TtsEngineRegistry {
    return new TtsEngineRegistry(dir, [], undefined, reason)
  }

  /** 对外清单（剥凭据）。顺序 = 落盘顺序（导入 / 新增的次序） */
  list(): TtsEnginePublic[] {
    return this.engines.map(toPublic)
  }

  /** 内部全量（合成请求要用 url / header / jsLib / auth）：**不外发**，路由只准用 list；返回活体引用（调用方只读）。 */
  get(id: string): HttpTtsEngine | null {
    return this.engines.find((e) => e.id === id) ?? null
  }

  /** 新增 / 更新一条引擎（id 是身份，来自路由路径）：返回对外投影。`auth` 三态：缺席 = 保留盘上凭据（「改个名字」不该连带
   *  抹掉登录态）；非空 = 覆盖；显式空凭据 = 删掉 auth（判据住 `parseAuth`）。其余可编辑字段整体替换（缺席 = 删掉那格）。
   *  第二个特例是 `voices`：缺席 = 保留、显式数组 = 整组替换、空数组 = 清掉。 */
  async put(id: string, input: TtsEngineInput): Promise<TtsEnginePublic> {
    // 身份首尾空白归一：导入路径已 trim，写入口不归一会让 ' http:1 ' 与 'http:1' 成为两条逻辑相同的记录。
    const key = id.trim()
    if (key === '') throw new InvalidRequestError('朗读引擎 id 不能为空')
    // 保留命名空间与导入同一条判据：写入口收下就等于造一行「清单里可用、合成必失败」的幽灵源。
    if (isReservedTtsEngineId(key)) {
      throw new InvalidRequestError(`朗读引擎 id 是保留命名空间（内置 / 浏览器直出 / 宿主服务）：${id}`)
    }
    // 与静态兄弟段重名（`RESERVED_ENGINE_IDS`）：路由静态优先，这条记录的改 / 删永远到不了服务。
    if (RESERVED_ENGINE_IDS.includes(key)) {
      throw new InvalidRequestError(`朗读引擎 id 与静态路由段重名（PUT / DELETE 会命中静态路由）：${id}`)
    }
    if (input.auth !== undefined) {
      const { issues } = parseAuth(input.auth)
      if (issues.length > 0) log.warn(`朗读引擎 ${key} 的登录态字段被忽略：${issues.join('；')}`)
    }
    // 计划在配方内算：prev 必须是锁内的当前值，锁外读会被并发 put 的旧值带偏。
    const plan: EditPlan = input.auth === undefined ? {} : { clearUnparsed: [key] }
    return this.edit(() => {
      const prev = this.get(key)?.auth
      const next = input.auth === undefined ? prev : parseAuth(input.auth).auth
      plan.required = !sameAuthOrUndefined(prev, next)
      if (plan.required && prev !== undefined && next === undefined && this.legacy.has(key)) {
        plan.legacyDeletions = new Set([key])
      }
      return toPublic(this.upsert(key, input).engine)
    }, plan)
  }

  /** 删除；返回是否命中（未知 id 静默 false，不排空写）。业务写是提交点；之后清凭据失败只留孤儿。 */
  async remove(id: string): Promise<boolean> {
    const key = id.trim()
    if (this.get(key) === null) return false
    let removed = false
    await this.edit(
      () => {
        const i = this.engines.findIndex((e) => e.id === key)
        if (i < 0) return
        this.engines.splice(i, 1)
        removed = true
      },
      { entityDeletion: true, clearUnparsed: [key] },
    )
    return removed
  }

  /**
   * 导入 legado HttpTTS 订阅：单对象或数组。顶层既非对象也非数组 / JSON 语法错 → **整次失败**（InvalidRequestError，400）；
   * 单条认不出 → 解析期抛 UnsupportedRuleError，只剪那一条并记 `failed`（半径 = 该条）；id 已在表里 → `updated`，否则 `added`。
   * 导入不携带凭据（更新既有 id 时盘上凭据照旧保留）；音色表随条携带，缺席同样保留盘上那份。
   */
  async importJson(json: string): Promise<TtsEngineImportReceipt> {
    let parsed: unknown
    try {
      parsed = JSON.parse(stripBom(json)) as unknown
    } catch (e) {
      throw new InvalidRequestError(`导入 JSON 解析失败：${e instanceof Error ? e.message : String(e)}`)
    }
    if (parsed === null || typeof parsed !== 'object') {
      throw new InvalidRequestError('导入 JSON 需为对象或数组（legado HttpTTS 订阅）')
    }
    const receipt: TtsEngineImportReceipt = { added: 0, updated: 0, failed: [] }
    const inputs: Array<TtsEngineInput & { id: string }> = []
    for (const [index, raw] of (Array.isArray(parsed) ? parsed : [parsed]).entries()) {
      try {
        inputs.push(parseImported(raw, index))
      } catch (e) {
        // 只接解析器那一种：别的异常是 bug，不许被吞成「导入了一条坏数据」
        if (!(e instanceof UnsupportedRuleError)) throw e
        receipt.failed.push({ index, message: e.message })
      }
    }
    if (inputs.length > 0) {
      // 解析先完成，配方只收已解析项：一次 edit / 一次业务写；中途失败整批回滚（不留下半批导入）。
      await this.edit(() => {
        for (const input of inputs) {
          const { existed } = this.upsert(input.id, input)
          if (existed) receipt.updated += 1
          else receipt.added += 1
        }
      })
    }
    return receipt
  }

  /** 等待全部待写落地（任务收尾 / 测试断言）；先等注册表锁尾，再等业务 writer 与凭据队列。 */
  async flush(): Promise<void> {
    await this.editTail
    // 两半都等到落地再抛：`Promise.all` 会在第一笔失败时提前 reject，断言方接着读盘会读到在途的旧文件。
    const settled = await Promise.allSettled([this.writer.flush(this.file), this.vault?.flush() ?? Promise.resolve()])
    for (const result of settled) if (result.status === 'rejected') throw result.reason
  }

  /** 卸载收尾：先封写闸，再等已受理的写落地（幂等）。 */
  async dispose(): Promise<void> {
    this.disposed = true
    await this.flush()
  }

  /** 写配方口：锁内同步改内存，再按计划提交凭据/业务写；撤销只在锁内发生。 */
  private async edit<T>(recipe: () => T, plan: EditPlan = {}): Promise<T> {
    if (this.disposed) throw new Error('朗读引擎写闸已关闭（插件已卸载）：拒绝写入')
    return this.exclusive(async () => {
      const snapshot = [...this.engines]
      const rollback = (): void => {
        this.engines.splice(0, this.engines.length, ...snapshot)
      }
      let result: T
      try {
        result = recipe()
      } catch (e) {
        rollback()
        throw e
      }
      const legacyDeletions = plan.legacyDeletions ?? new Set<string>()
      // 两种提交点不能同批：一个已提交、另一个失败时无法用一次撤销同时保证。
      if (plan.entityDeletion === true && (plan.required === true || legacyDeletions.size > 0)) {
        rollback()
        throw new Error('同一次 edit 不允许同时删除实体与变更凭据（提交点不同）')
      }
      const vault = this.vault
      // 凭据变更先判只读：只读时只撤销内存，绝不先抹业务 JSON 再撞 store。
      if (vault !== undefined && vault.readOnly && (plan.required === true || legacyDeletions.size > 0)) {
        rollback()
        throw new CredentialStoreReadOnlyError(vault.degradedReason ?? '只读会话')
      }
      // 实体删除：业务写就是提交点；之后的孤儿清理失败不回滚。
      if (plan.entityDeletion === true) {
        try {
          await this.forceWrite()
        } catch (e) {
          rollback()
          throw e
        }
      }
      // legacy 登出：先让业务文件确认「没有 auth」，再删 store（反过来会复活）。
      if (legacyDeletions.size > 0) {
        try {
          await this.forceWrite()
        } catch (e) {
          rollback()
          throw e
        }
        for (const id of legacyDeletions) this.legacy.delete(id)
      }
      if (vault !== undefined && !vault.readOnly) {
        try {
          await vault.sync('tts-engine', this.projection())
        } catch (e) {
          if (plan.required === true || legacyDeletions.size > 0) {
            rollback()
            throw e
          }
          log.error('朗读引擎凭据同步失败（本次沿用内嵌/上次确认值，下次 edit 再试）', e)
        }
      }
      // 坏原文只在凭据变更 / 实体删除确认后清：no-op 写（等值 / 空登出）不销毁唯一证据。
      if (plan.required === true || plan.entityDeletion === true) {
        for (const id of plan.clearUnparsed ?? []) this.unparsed.delete(id)
      }
      if (plan.entityDeletion !== true && legacyDeletions.size === 0) await this.scheduleWrite()
      return result
    })
  }

  /** 注册表级串行：前一编辑（含其异步提交）完成后才轮到下一次。 */
  private exclusive<T>(run: () => Promise<T>): Promise<T> {
    const next = this.editTail.then(run, run)
    this.editTail = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  /** 强制把当前内存快照落盘（删除/legacy 登出的提交点）。 */
  private async forceWrite(): Promise<void> {
    await this.scheduleWrite()
    await this.writer.flush(this.file)
  }

  private projection(): Map<string, SourceAuth | undefined> {
    const live = new Map<string, SourceAuth | undefined>()
    for (const engine of this.engines) live.set(engine.id, engine.auth)
    return live
  }

  /** 落盘快照：按条剥 auth——store 已有该 id 才删；种子/迁移失败保留内嵌；损坏原文写回。 */
  private persistedEngines(): unknown[] {
    return this.engines.map((engine) => {
      const row: Record<string, unknown> = { ...engine }
      if (this.vault?.get('tts-engine', engine.id) !== undefined) delete row.auth
      const raw = this.unparsed.get(engine.id)
      if (raw !== undefined) row.auth = raw
      return row
    })
  }

  private scheduleWrite(): Promise<void> | undefined {
    return this.writer.schedule(this.file, this.persistedEngines())
  }

  /** 新增或原位替换：id 命中 → 保位次（列表序不因更新而漂），miss → 追加。lastUpdateTime 由注册表盖章。 */
  private upsert(id: string, input: TtsEngineInput): { engine: HttpTtsEngine; existed: boolean } {
    const name = input.name.trim()
    const url = input.url.trim()
    if (name === '') throw new InvalidRequestError('朗读引擎 name 不能为空')
    if (url === '') throw new InvalidRequestError('朗读引擎 url 不能为空')
    const i = this.engines.findIndex((e) => e.id === id)
    const prev = i < 0 ? undefined : this.engines[i]
    const auth = input.auth === undefined ? prev?.auth : parseAuth(input.auth).auth
    // 音色表的落位是特例：缺席 = 保留盘上那份（与 `auth` 同族），显式数组 = 整组替换、空数组 = 清掉。清掉落成**删键**而不是存 `[]`：
    // 「没有音色表」的表达是缺席（界面据此不渲染），存空表会渲染出一行假控件。
    const voices = input.voices === undefined ? prev?.voices : input.voices
    const engine: HttpTtsEngine = {
      id,
      name,
      url,
      ...editableFieldsOf(input),
      lastUpdateTime: Date.now(),
      ...(voices === undefined || voices.length === 0 ? {} : { voices }),
      ...(auth === undefined ? {} : { auth }),
    }
    if (i < 0) this.engines.push(engine)
    else this.engines[i] = engine
    return { engine, existed: i >= 0 }
  }

  private get file(): string {
    return path.join(this.dir, 'tts-engines.json')
  }
}
