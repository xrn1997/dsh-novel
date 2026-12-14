import path from 'node:path'
import type { SourceAuth } from '../types.js'
import { log } from '../http/log.js'
import { CorruptJsonError, readJson, writeJsonAtomic } from './storage.js'
import type { AtomicWriteOptions } from './storage.js'

/**
 * 凭据文件（`secrets.json`）：`auth` 的唯一持久之家。
 *
 * 四条口径：
 * - **业务 JSON 不含 auth，本文件只含 auth**；内存水合由两个注册表做，消费方（fetcher / 投影 / 工具面）零改动。
 * - **写入确认 = resolve**：整表投影在队列内算、写盘、再提交内存；reject 时内存与盘都保持调用前状态。
 * - **损坏不折叠**：不存在 ≠ 损坏 ≠ 空凭据。解析不了的文件按「未登录」降级（可写，重建）；版本不符/读不了按只读会话降级，绝不覆盖。
 * - **按条保留**：活属主的损坏条目原样留在文件里，`get` 不返回；属主消失才由下一次 sync 清掉。
 */

/** 凭据类别。键 = `<kind>/<id>`。 */
export type SecretKind = 'source' | 'tts-engine'

const VERSION = 1

interface VaultFile {
  version: number
  entries: Record<string, unknown>
}

/** `parseAuth` 的结果：`issues` 只写字段名与原因，不含值（日志会原样带上它）。 */
export interface AuthParse {
  auth?: SourceAuth
  issues: string[]
}

/** 写口注入：生产用 `writeJsonAtomic`，测试用可控失败/计数的实现。 */
export type SecretWriter = (file: string, data: unknown, opts: AtomicWriteOptions) => Promise<void>

/** 版本不符或文件读不了时的具名错误；调用方据此给用户「凭据文件暂不可写」而不是通用 500。 */
export class CredentialStoreReadOnlyError extends Error {
  constructor(reason: string) {
    super(`凭据文件只读：${reason}`)
    this.name = 'CredentialStoreReadOnlyError'
  }
}

function fileOf(dir: string): string {
  return path.join(dir, 'secrets.json')
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 字符串值记录：非对象、null、数组、值非 string 都不算可用凭据。空对象是合法空表，算不算「有内容」由调用方判。 */
function stringRecordOf(value: unknown): Record<string, string> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const entries = Object.entries(value)
  return entries.every(([, v]) => typeof v === 'string') ? Object.fromEntries(entries) : undefined
}

/** 空表与缺席同义（落位不建键——`hasAuth` 与出站头都只认有内容的表）。 */
function nonEmptyRecord(value: Record<string, string> | undefined): Record<string, string> | undefined {
  return value === undefined || Object.keys(value).length === 0 ? undefined : value
}

/**
 * 凭据的**单点**形状判据：写入口（路由 / 导入）与落盘读口（load / get）共用。
 * 只收 SourceAuth 的五个合法键；坏格只剪该格并记 issue（cookies 坏则无凭据）。
 * 保留 `expired` / `acquiredAt`：fetcher 的过期判据与 `authExpired` 投影都读它们，不能像旧的 TTS `authOf` 那样丢。
 */
export function parseAuth(raw: unknown): AuthParse {
  if (raw === undefined) return { issues: [] }
  if (!isPlainObject(raw)) return { issues: ['auth 不是对象'] }
  const issues: string[] = []
  const cookies = stringRecordOf(raw.cookies)
  if (cookies === undefined) issues.push('cookies 必须是字符串值记录')
  const headersRaw = raw.headers === undefined ? undefined : stringRecordOf(raw.headers)
  if (raw.headers !== undefined && headersRaw === undefined) issues.push('headers 必须是字符串值记录')
  const loginInfoRaw = raw.loginInfo === undefined ? undefined : stringRecordOf(raw.loginInfo)
  if (raw.loginInfo !== undefined && loginInfoRaw === undefined) issues.push('loginInfo 必须是字符串值记录')
  const headers = nonEmptyRecord(headersRaw)
  const loginInfo = nonEmptyRecord(loginInfoRaw)
  const acquiredAt = typeof raw.acquiredAt === 'number' && Number.isFinite(raw.acquiredAt) ? raw.acquiredAt : undefined
  if (raw.acquiredAt !== undefined && acquiredAt === undefined) issues.push('acquiredAt 必须是有限数字')
  const expired = typeof raw.expired === 'boolean' ? raw.expired : undefined
  if (raw.expired !== undefined && expired === undefined) issues.push('expired 必须是布尔值')
  // cookies 是必填格：它坏了就没有可用的凭据，只留 issues 给调用方留痕。
  if (cookies === undefined) return { issues }
  // 空表 = 没有 auth（不建键）；否则 hasAuth 会为空记录报 true。
  if (Object.keys(cookies).length === 0 && headers === undefined && loginInfo === undefined) return { issues }
  return {
    auth: {
      cookies,
      ...(headers === undefined ? {} : { headers }),
      ...(loginInfo === undefined ? {} : { loginInfo }),
      ...(acquiredAt === undefined ? {} : { acquiredAt }),
      ...(expired === undefined ? {} : { expired }),
    },
    issues,
  }
}

/** 容器形状只到「顶层对象 + entries 对象」；version 由 load 单独判，才能区分「损坏」与「更高版本」。 */
function validateContainer(raw: unknown): void {
  if (!isPlainObject(raw)) throw new Error('secrets.json 顶层必须是对象')
  if (!isPlainObject(raw.entries)) throw new Error('secrets.json 的 entries 必须是对象')
}

function kindOfKey(key: string): SecretKind | undefined {
  if (key.startsWith('source/')) return 'source'
  if (key.startsWith('tts-engine/')) return 'tts-engine'
  return undefined
}

/** 稳定 dump：entries 按键排序，便于 diff、测试与人工查看。 */
function dumpOf(entries: ReadonlyMap<string, unknown>): VaultFile {
  // 无原型：手改文件里出现 `__proto__` 之类的 key 时，普通对象赋值会改原型而不是建自有键。
  const sorted: Record<string, unknown> = Object.create(null) as Record<string, unknown>
  for (const key of [...entries.keys()].sort()) sorted[key] = entries.get(key)
  return { version: VERSION, entries: sorted }
}

function sameEntries(a: ReadonlyMap<string, unknown>, b: ReadonlyMap<string, unknown>): boolean {
  return JSON.stringify(dumpOf(a)) === JSON.stringify(dumpOf(b))
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

export class SecretVault {
  private readonly file: string
  private readonly writer: SecretWriter
  /** 已确认落盘的内存镜像；只在写成功后整体替换。 */
  private entries: Map<string, unknown>
  /** 串行队列：所有 sync 在自己的回调里读 entries、算 next、写盘、提交。 */
  private tail: Promise<unknown> = Promise.resolve()
  /** 非空 = 本次会话的凭据文件是降级状态（损坏 / 版本不符 / 读不了）。 */
  readonly degradedReason: string | undefined
  /** 版本不符或读不了：本次会话只读；一次写失败不会把会话翻成只读。 */
  readonly readOnly: boolean

  private constructor(
    file: string,
    entries: Map<string, unknown>,
    writer: SecretWriter,
    degradedReason: string | undefined,
    readOnly: boolean,
  ) {
    this.file = file
    this.entries = entries
    this.writer = writer
    this.degradedReason = degradedReason
    this.readOnly = readOnly
  }

  /**
   * 从数据根加载。缺席 = 空表；解析/容器损坏 = 空表 + 可写 + 降级（`readJson` 已备份 `.bak`）；
   * 版本不符 / 读不了 = 空表 + 只读 + 降级（没读到的东西不许假设为空后覆盖）。
   */
  static async load(dir: string, opts: { writer?: SecretWriter } = {}): Promise<SecretVault> {
    const file = fileOf(dir)
    const writer = opts.writer ?? writeJsonAtomic
    let parsed: VaultFile
    try {
      parsed = await readJson<VaultFile>(file, { version: VERSION, entries: {} }, validateContainer, { mode: 0o600 })
    } catch (e) {
      if (e instanceof CorruptJsonError) {
        log.error(`凭据文件损坏，本次会话按未登录处理（重新登录会重建；原文件已备份）：${file}`, e)
        return new SecretVault(file, new Map(), writer, '凭据文件损坏（已备份 .bak）', false)
      }
      log.error(`凭据文件无法读取，本次会话按未登录且只读处理：${file}`, e)
      return new SecretVault(file, new Map(), writer, `凭据文件无法读取：${messageOf(e)}`, true)
    }
    if (parsed.version !== VERSION) {
      const reason = `secrets.json 版本 ${String(parsed.version)} 与当前 ${VERSION} 不符`
      log.error(`凭据文件版本不符，本次会话只读（不覆盖更高版本）：${file}（${reason}）`)
      return new SecretVault(file, new Map(), writer, reason, true)
    }
    const entries = new Map<string, unknown>(Object.entries(parsed.entries))
    for (const [key, value] of entries) {
      if (kindOfKey(key) === undefined) continue
      const { issues } = parseAuth(value)
      if (issues.length > 0) log.warn(`凭据条目无法识别，保留原文但不启用：${key}（${issues.join('；')}）`)
    }
    return new SecretVault(file, entries, writer, undefined, false)
  }

  /** 已确认的凭据；损坏条目返回 undefined（加载时已记过 id，不重复刷日志）。 */
  get(kind: SecretKind, id: string): SourceAuth | undefined {
    return parseAuth(this.entries.get(`${kind}/${id}`)).auth
  }

  /** 条目是否在（含损坏原文）：投影判「属主还在」用；损坏条目 `get` 给不出值，但也不该被当孤儿清掉。 */
  has(kind: SecretKind, id: string): boolean {
    return this.entries.has(`${kind}/${id}`)
  }

  /**
   * 整表投影：`live` 是该 kind 的全部活实体（有凭据给值，无凭据给 undefined；缺席 = 实体已删）。
   * resolve = 已落盘；reject = 内存与盘都未变。无变化直接 resolve，不碰只读检查、不写队列。
   */
  sync(kind: SecretKind, live: ReadonlyMap<string, SourceAuth | undefined>): Promise<void> {
    const run = this.tail.then(
      () => this.commit(kind, live),
      () => this.commit(kind, live),
    )
    // 队尾只记「轮到谁」，失败留给这一笔的调用方；下一次 sync 仍要能跑。
    this.tail = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  /** 等齐队列。失败已交给各自 sync 的调用方，这里不重复抛。 */
  async flush(): Promise<void> {
    await this.tail
  }

  private async commit(kind: SecretKind, live: ReadonlyMap<string, SourceAuth | undefined>): Promise<void> {
    const prefix = `${kind}/`
    const next = new Map(this.entries)
    const seen = new Set<string>()
    for (const [id, value] of live) {
      seen.add(id)
      const key = prefix + id
      const cur = next.get(key)
      if (value === undefined) {
        if (cur === undefined) continue
        // 活属主 + 无凭据：合法条目是登出；只有「没有可用 auth」的损坏条目才保留原文（I-6）。
        // 部分损坏（auth 可用、个别可选格坏了）在登出时照删——否则登录态会从坏条目里复活。
        const parsedCur = parseAuth(cur)
        if (parsedCur.auth === undefined && parsedCur.issues.length > 0) continue
        next.delete(key)
        continue
      }
      const want = parseAuth(value)
      if (want.issues.length > 0) {
        throw new Error(`凭据值无法识别（${key}）：${want.issues.join('；')}`)
      }
      if (want.auth === undefined) {
        // 空凭据与 undefined 同义；完全损坏的原文仍然保留。
        if (cur !== undefined) {
          const parsedCur = parseAuth(cur)
          if (!(parsedCur.auth === undefined && parsedCur.issues.length > 0)) next.delete(key)
        }
        continue
      }
      next.set(key, want.auth)
    }
    // 属主消失：连同损坏条目一起清（秘密不留在已删实体名下）。
    for (const key of [...next.keys()]) {
      if (!key.startsWith(prefix)) continue
      if (!seen.has(key.slice(prefix.length))) next.delete(key)
    }
    if (sameEntries(next, this.entries)) return
    if (this.readOnly) throw new CredentialStoreReadOnlyError(this.degradedReason ?? '只读会话')
    await this.writer(this.file, dumpOf(next), { mode: 0o600, dirMode: 0o700 })
    this.entries = next
  }
}
