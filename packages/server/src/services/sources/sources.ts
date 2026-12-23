import { z } from 'zod'
import { SOURCE_STATUSES } from '@dsh-novel/shared/wire.js'
import { promises as fs } from 'node:fs'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { NovelSource, ProbeReview, SourceAuth, SourceStatus } from '../types.js'
import type { NormalizeResult } from './normalize.js'
import { rehydrateStoredSource } from './normalize.js'
import { dedupKey } from './intake.js'
import { applyCapabilityPatch, capabilitiesOf, DEFAULT_CAPABILITIES, normalizeCapabilities } from './capabilities.js'
import type { SourceCapabilities, SourceCapabilityPatch } from './capabilities.js'
import { commitCredentialEdits, credentialProjectionOf, persistedRowsOf } from './sources-commit.js'
import {
  backupPathOf,
  CorruptJsonError,
  createDebouncedWriter,
  PERSIST_WINDOW_MS,
  quarantinePathOf,
  readJson,
  writeJsonAtomic,
} from '../cache/storage.js'
import { CredentialStoreReadOnlyError, parseAuth } from '../cache/vault.js'
import type { SecretVault } from '../cache/vault.js'
import { log } from '../http/log.js'

/** 书源对外视图：**绝不含 raw / rules / auth**——凭据与原文只落盘；hasHeader/hasAuth/authExpired 只给布尔状态位，形状定义在 wire 契约。 */
export type { SourcePublic } from '@dsh-novel/shared/wire.js'
import type { LoginUiField, LoginUiText, SourcePublic } from '@dsh-novel/shared/wire.js'

/** edit 的变更句柄：注册表的 mutator 只有这一套；它们只在 edit 的 recipe 内可用——变更与落盘不可分。 */
export interface SourceEdit {
  /** 配方内按地址查当前活体，历史重复项沿清单顺序返回。 */
  atAddress(baseUrl: string): readonly NovelSource[]
  add(result: NormalizeResult): NovelSource
  replace(id: string, result: NormalizeResult): NovelSource
  remove(id: string): boolean
  removeAll(ids: string[]): number
  /** `review` 第 5 参：`undefined` 不动旧排期、`null` 删除、对象写入（判定落定清排期的唯一入口） */
  setStatus(id: string, status: SourceStatus, detail?: string, probedAt?: number, review?: ProbeReview | null): boolean
  setEnabled(id: string, enabled: boolean): boolean
  setAiSearch(id: string, aiSearch: boolean): boolean
  setAuth(id: string, auth: SourceAuth | undefined): boolean
  /** 基于当前活体的合并：`fn` 在配方内（锁内）读 `prev`，避免锁外 RMW 把并发编辑的回滚值复活。 */
  updateAuth(id: string, fn: (prev: SourceAuth | undefined) => SourceAuth | undefined): boolean
  /** 授权位合并：只写 patch 里在场的位，返回是否找到该源（能力表本身归 `capabilities.ts`） */
  setCapabilities(id: string, patch: SourceCapabilityPatch): boolean
}

/** 合并落盘阈值：累计 N 次变更强制写一次（计数跨定时器/flush 写累计，阈值触发才复位）。export 只为测试按它对齐第 N 次变更。 */
export const PERSIST_EVERY = 20

/** 书源注册表：加载 / 变更（edit 原子入口）/ 只读投影 / 合并落盘；落盘是内部事务，interface 上没有 persist。 */
/** loginUi 的可渲染子集：JSON 数组里的 text/password/button 行；`@js:` 生成形态与字面 `webView` 行不投影，UI 回退 cookie 录入。
 *  button 只收有非空 action 的行。**内部行带 action**：服务端按同名行查脚本；`toPublic` 只投影 name/type。`name` 同时是 loginInfo 的键与标签。 */
export interface LoginUiActionRow {
  name: string
  type: 'button'
  action: string
}

export type LoginUiRow = LoginUiText | LoginUiActionRow

export function loginUiOf(raw: unknown): LoginUiRow[] | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const v = (raw as Record<string, unknown>).loginUi
  if (typeof v !== 'string' || v.trim() === '') return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(v)
  } catch {
    return undefined
  }
  if (!Array.isArray(parsed)) return undefined
  const out: LoginUiRow[] = []
  for (const row of parsed) {
    if (row === null || typeof row !== 'object') continue
    const r = row as Record<string, unknown>
    const type = typeof r.type === 'string' ? r.type : 'text'
    const name = typeof r.name === 'string' ? r.name.trim() : ''
    if (name === '') continue
    if (type === 'text' || type === 'password') {
      out.push({ name, type, ...(typeof r.default === 'string' ? { default: r.default } : {}) })
      continue
    }
    if (type === 'button') {
      const action = typeof r.action === 'string' ? r.action.trim() : ''
      if (action === '') continue
      out.push({ name, type: 'button', action })
    }
  }
  return out.length === 0 ? undefined : out
}

const storedSource = z.object({
  id: z.string().min(1),
  name: z.string(),
  baseUrl: z.string(),
  importedAt: z.number(),
  status: z.enum(SOURCE_STATUSES),
  groups: z.array(z.string()).optional(),
  enabled: z.boolean().optional(),
  rules: z.record(z.string(), z.unknown()),
  // 行级只做「可能带 auth」的占位：auth 的语义校验归凭据层的 parseAuth（坏 auth 只废该条登录态，不隔离整行）。
  auth: z.unknown().optional(),
})

/** 两份 auth 的规范形比较：只比 parseAuth 认得的格，避免键序/多余键造成假分歧。 */
function sameAuth(a: SourceAuth, b: SourceAuth): boolean {
  return JSON.stringify(parseAuth(a).auth) === JSON.stringify(parseAuth(b).auth)
}

function sameAuthOrUndefined(a: SourceAuth | undefined, b: SourceAuth | undefined): boolean {
  return a === undefined || b === undefined ? a === b : sameAuth(a, b)
}

/** 隔离行（`.invalid.json` 条目）里可用的 id：行本身读不出，但凭据属主仍算它的，直到修复或明确删除。 */
function quarantineRowId(row: unknown): string | undefined {
  if (row === null || typeof row !== 'object' || Array.isArray(row)) return undefined
  const id = (row as Record<string, unknown>).id
  return typeof id === 'string' && id !== '' ? id : undefined
}

/** 读隔离清单（`.invalid.json`）：缺失 → 空表；损坏与源清单同口径，由 `readJson` 备份并抛错——
 *  按空名单继续会把仍算属主的隔离行凭据当孤儿清掉。 */
async function readQuarantinedRows(file: string): Promise<unknown[]> {
  return readJson<unknown[]>(
    file,
    [],
    (raw) => {
      if (!Array.isArray(raw)) throw new Error('sources.json 隔离清单顶层必须是数组')
    },
    { mode: 0o600 },
  )
}

export class SourceRegistry {
  /** 落盘调度只住 writer：注册表只排写（调用 schedule）与等 flush，不另持 timer/chain。 */
  private readonly writer: ReturnType<typeof createDebouncedWriter>
  private readonly byId = new Map<string, number>()
  private readonly byAddress = new Map<string, number[]>()
  private readonly dir: string
  private readonly sources: NovelSource[]
  /** 凭据层：投影与消费方仍读内存里的 `auth`，只有落盘位置变了。缺席 = 旧口径（凭据内嵌 sources.json）。 */
  private readonly vault: SecretVault | undefined
  /** 加载时内嵌有效过的 id（会话级）：删除走「先确认业务写」的顺序，防止 store 删了、内嵌还在。 */
  private readonly legacy = new Set<string>()
  /** 上次删源后的孤儿凭据清理失败待重试：下次任意 edit（含纯元数据）再试一次 sync。 */
  private vaultSyncPending = false
  /** 内嵌原文但无法解析的 id：内存不启用，写回时原样放回，不销毁证据。 */
  private readonly unparsed = new Map<string, unknown>()
  /** 隔离行的原文名单（`.invalid.json`）：带 id 的条目仍算凭据属主，修复或明确删除前不移出。 */
  private readonly quarantined: unknown[]
  /** 注册表级串行：配方同步跑，提交异步；撤销只在锁内发生。 */
  private editTail: Promise<unknown> = Promise.resolve()
  private disposed = false // 只拒绝新编辑，已入队的编辑仍须完整提交

  private constructor(dir: string, sources: NovelSource[], vault?: SecretVault, quarantined: unknown[] = []) {
    this.dir = dir
    this.sources = sources
    this.vault = vault
    this.quarantined = quarantined
    // sources.json 含源凭据（auth）：落盘与新建目录都按敏感口径，别让一次 edit 把 hardenDataDir 的 0600 写回 0644。
    this.writer = createDebouncedWriter(PERSIST_WINDOW_MS, {
      threshold: PERSIST_EVERY,
      mode: 0o600,
      dirMode: 0o700,
    })
    this.reindex()
  }

  /** 两张索引都指向清单位置。追加只登记新行，同址替换原位生效；批删、改址、回滚才重建。 */
  private indexSource(source: NovelSource, index: number): void {
    this.byId.set(source.id, index)
    const key = dedupKey(source.baseUrl)
    const positions = this.byAddress.get(key)
    if (positions === undefined) this.byAddress.set(key, [index])
    else positions.push(index)
  }

  private reindex(): void {
    this.byId.clear()
    this.byAddress.clear()
    this.sources.forEach((row, i) => this.indexSource(row, i))
  }

  private atAddress(baseUrl: string): NovelSource[] {
    const positions = this.byAddress.get(dedupKey(baseUrl)) ?? []
    return positions.map((index) => {
      const source = this.sources[index]
      if (source === undefined) throw new Error('书源地址索引越界')
      return source
    })
  }

  /** dir = novel 根；sources.json **缺失** → 空表（首启常态）；**结构损坏**（非 JSON / 非数组）→ CorruptJsonError 响亮失败
   *  （绝不折叠成空表——下一次 edit 会覆盖整文件）。**单行形状不合法 / id 重复** → 该行移入 `.invalid.json`，
   *  合法行继续加载（失败半径只到那一行）；全部行都读不出时仍整份拒收并留 `.bak`，避免空表被下一次写覆盖。
   *  `.invalid.json` 同时是隔离属主的持久名单：带 id 的坏行在修复重导（源清单出现同 id 合法行）或明确删除前
   *  始终算活属主，凭据不被整表同步当孤儿清掉（`ADR-0186`）。
   *  存量收敛的逐字段机械住 `normalize.rehydrateStoredSource`；这里只触发一次并落盘。 */
  static async load(dir: string, vault?: SecretVault): Promise<SourceRegistry> {
    const file = path.join(dir, 'sources.json')
    const rows = await readJson<unknown[]>(
      file,
      [],
      (raw) => {
        if (!Array.isArray(raw)) throw new Error('sources.json 顶层必须是数组')
      },
      { mode: 0o600 },
    )
    const sources: NovelSource[] = []
    const rejected: unknown[] = []
    const seen = new Set<string>()
    for (const row of rows) {
      if (!storedSource.safeParse(row).success) {
        rejected.push(row)
        continue
      }
      const source = row as NovelSource
      if (seen.has(source.id)) {
        rejected.push(row)
        continue
      }
      seen.add(source.id)
      sources.push(source)
    }
    const quarantine = quarantinePathOf(file)
    const priorQuarantine = await readQuarantinedRows(quarantine)
    const validIds = new Set(sources.map((s) => s.id))
    // 合并隔离名单：同 id 的合法行是修复，取代旧的隔离条目；本轮新隔离的坏行原样追加（只在完全相同的行上去重）。
    const quarantined: unknown[] = []
    const quarantinedKeys = new Set<string>()
    const keepQuarantined = (row: unknown): void => {
      const key = JSON.stringify(row)
      if (quarantinedKeys.has(key)) return
      quarantinedKeys.add(key)
      quarantined.push(row)
    }
    for (const row of priorQuarantine) {
      const id = quarantineRowId(row)
      if (id !== undefined && validIds.has(id)) continue
      keepQuarantined(row)
    }
    for (const row of rejected) keepQuarantined(row)
    const quarantineChanged =
      quarantined.length !== priorQuarantine.length ||
      quarantined.some((row, index) => JSON.stringify(row) !== JSON.stringify(priorQuarantine[index]))
    const writeQuarantine = async (): Promise<void> => {
      if (!quarantineChanged) return
      // 坏行可能内嵌 auth：隔离文件与源清单同口径，不把凭据按缺省权限摊出来。
      await writeJsonAtomic(quarantine, quarantined, { mode: 0o600, dirMode: 0o700 })
    }
    if (rejected.length > 0) {
      await writeQuarantine()
      if (sources.length === 0) {
        // 备份失败不盖过整份拒收的响亮错误，但留痕（隔离文件已保住坏行原文）。
        await fs.copyFile(file, backupPathOf(file)).catch((e: unknown) => {
          log.warn(`sources.json 全损备份失败（${backupPathOf(file)}）：${e instanceof Error ? e.message : String(e)}`)
        })
        // 备份同样含凭据：副本权限随源文件走，但不赌 copyFile 的实现，显式收紧一次。
        await fs.chmod(backupPathOf(file), 0o600).catch(() => undefined)
        throw new CorruptJsonError(file, new Error(`${rejected.length} 条书源均无法读取（已隔离到 ${quarantine}）`))
      }
      log.error(
        `sources.json 有 ${rejected.length} 条书源无法读取，已隔离到 ${quarantine}；其余 ${sources.length} 条继续加载`,
      )
    } else if (quarantineChanged) {
      // 修复后撤掉旧的隔离条目；写失败只留痕，下次启动按合并结果重试。
      await writeQuarantine().catch((e: unknown) => log.error('书源隔离清单更新失败：下次启动重试', e))
    }
    let changed = rejected.length > 0
    for (const s of sources) {
      if (rehydrateStoredSource(s)) changed = true
      if (normalizeStoredProbe(s)) changed = true
      if (normalizeStoredCapabilities(s)) changed = true
    }
    /* 凭据：内嵌只作种子，store 有已确认条目即权威；坏内嵌原文保留但不启用。
       顺序是「先确认 store 写成，再让业务 JSON 剥 auth」；失败只降级为继续内嵌，下次 edit/启动重试。 */
    const live = new Map<string, SourceAuth | undefined>()
    const legacy = new Set<string>()
    const unparsed = new Map<string, unknown>()
    let hadInline = false
    for (const s of sources) {
      const rawAuth = (s as { auth?: unknown }).auth
      if (rawAuth === undefined) {
        const stored = vault?.get('source', s.id)
        if (stored !== undefined) s.auth = stored
        live.set(s.id, stored)
        continue
      }
      hadInline = true
      const { auth, issues } = parseAuth(rawAuth)
      if (issues.length > 0) {
        log.warn(`书源 ${s.id} 的登录态字段无法识别（坏格已剪除；无可用 auth 时保留原文）：${issues.join('；')}`)
      }
      if (auth === undefined) {
        const stored = vault?.get('source', s.id)
        if (stored !== undefined) {
          // 凭据文件有可用值：以它为准，内嵌坏原文不再写回。
          s.auth = stored
          live.set(s.id, stored)
          changed = true
        } else {
          // 唯一副本是坏原文：原样留在业务 JSON 里（写回时放回），内存不启用。
          unparsed.set(s.id, rawAuth)
          delete s.auth
          live.set(s.id, undefined)
        }
        continue
      }
      legacy.add(s.id)
      const stored = vault?.get('source', s.id)
      if (stored !== undefined) {
        if (!sameAuth(stored, auth)) {
          log.warn(`书源 ${s.id} 的登录态在业务清单与凭据文件不一致（以凭据文件为准）`)
        }
        s.auth = stored
        live.set(s.id, stored)
        changed = true // 盘上那份内嵌 auth 要重写掉
      } else {
        s.auth = auth
        live.set(s.id, auth)
      }
    }
    // 隔离的坏行不是「属主消失」：只要 id 还在隔离名单里就算活属主，凭据按 store 现值带入投影，保留待修复重导
    // （I4 失败半径只到那一行）。损坏条目 get 给不出值，commit 按「无可用 auth」保留原文；has 判存在，避免被当孤儿清掉。
    for (const row of quarantined) {
      const id = quarantineRowId(row)
      if (id === undefined || live.has(id)) continue
      if (vault?.has('source', id) === true) live.set(id, vault.get('source', id))
    }
    if (vault !== undefined && !vault.readOnly) {
      try {
        await vault.sync('source', live)
        if (hadInline) changed = true // 迁移/剥除已确认，重写业务清单
      } catch (e) {
        log.error('凭据同步失败：sources.json 继续内嵌 auth，下次 edit/启动重试', e)
      }
    }
    const reg = new SourceRegistry(dir, sources, vault, quarantined)
    for (const id of legacy) reg.legacy.add(id)
    for (const [id, raw] of unparsed) reg.unparsed.set(id, raw)
    if (changed) {
      await reg.scheduleWrite()
      await reg.writer
        .flush(reg.file)
        .catch((e: unknown) => log.error('sources.json 凭据重写失败：本次继续内嵌 auth，下次启动重试', e))
    }
    return reg
  }

  // ── 变更面（唯一入口）────────────────────────────────────────────────

  /**
   * 原子变更：recipe 在注册表锁内同步执行，返回 recipe 的值；recipe 抛错 → edit reject。
   * 提交（凭据 sync / 删除的业务写）异步，撤销只在锁内发生。只有凭据提交失败（或 legacy 登出的
   * 强制业务写失败）回滚内存；实体删除的业务写一旦成功就是提交点，之后孤儿清理失败只告警。
   */
  async edit<T>(recipe: (tx: SourceEdit) => T, opts?: { skipUnchanged?: boolean; onCommit?: () => void }): Promise<T> {
    if (this.disposed) throw new Error('书源写闸已关闭（插件已卸载）：拒绝写入')
    return this.exclusive(async () => {
      // 事务期间暂停前一次的惰性防抖定时器：避免异步提交（写隔离名单 / vault.sync）途中触发 `persistedRows()`
      // 把未提交修改或未剥离的明文 auth 写进 sources.json；回滚或跳过写盘时由 finally 恢复定时器。
      const releaseHold = this.writer.hold(this.file)
      try {
        // 仅记录本次写过的行。更新只替换顶层字段，逆序撤销时保留列表和行的活体身份。
        const undo: (() => void)[] = []
        const legacyDeletions = new Set<string>()
        /** 本次确实写入/清除过凭据的 id（尺寸判提交要求；Set 不被 TS 窄化成字面量）。 */
        const requiredWrites = new Set<string>()
        let removalCount = 0
        const removeAll = (ids: string[]): number => {
          const removed = this.removeAll(ids, undo)
          removalCount += removed
          return removed
        }
        // 编辑只能从隔离名单移除条目，新增隔离只发生在加载时。
        const quarantineCount = this.quarantined.length
        const change = (id: string, apply: () => boolean): boolean => {
          const row = this.get(id)
          if (!row) return false
          const before = { ...row }
          undo.push(() => {
            for (const key of Object.keys(row)) if (!Object.hasOwn(before, key)) Reflect.deleteProperty(row, key)
            Object.assign(row, before)
          })
          return apply()
        }
        const rollback = (): void => {
          for (const revert of undo.reverse()) revert()
          this.reindex()
        }
        /** 凭据写入的唯一入口：规范形落内存，并按「值变了 / 是 legacy 登出」记提交要求。 */
        const applyAuth = (id: string, nextRaw: unknown): boolean => {
          const row = this.get(id)
          if (!row) return false
          const prev = row.auth
          const parsed = nextRaw === undefined ? { auth: undefined, issues: [] } : parseAuth(nextRaw)
          if (parsed.issues.length > 0) log.warn(`书源 ${id} 的登录态字段被忽略：${parsed.issues.join('；')}`)
          const next = parsed.auth
          // 等值写不是凭据变更：不记提交要求（只读会话里等值 setAuth 按 no-op 成功，与 TTS 同口径），
          // 也不动坏原文——no-op 登出不销毁唯一证据（vault 对损坏条目同样保留）。
          if (sameAuthOrUndefined(prev, next)) return true
          const raw = this.unparsed.get(id)
          if (raw !== undefined) {
            this.unparsed.delete(id)
            undo.push(() => this.unparsed.set(id, raw))
          }
          requiredWrites.add(id)
          if (prev !== undefined && next === undefined && this.legacy.has(id)) legacyDeletions.add(id)
          return change(id, () => this.setAuth(id, next))
        }
        let result: T
        try {
          result = recipe({
            atAddress: (baseUrl) => this.atAddress(baseUrl),
            add: (r) => {
              const row = this.add(r)
              undo.push(() => {
                this.sources.pop()
              })
              return row
            },
            replace: (id, r) => {
              const before = this.get(id)
              const row = this.replace(id, r)
              if (before)
                undo.push(() => {
                  this.sources[this.sources.indexOf(row)] = before
                })
              return row
            },
            remove: (id) => removeAll([id]) > 0,
            removeAll,
            setStatus: (id, s, d, p, r) => change(id, () => this.setStatus(id, s, d, p, r)),
            setEnabled: (id, e) => change(id, () => this.setEnabled(id, e)),
            setAiSearch: (id, e) => change(id, () => this.setAiSearch(id, e)),
            setAuth: (id, a) => applyAuth(id, a),
            updateAuth: (id, fn) => {
              const row = this.get(id)
              if (!row) return false
              return applyAuth(id, fn(row.auth))
            },
            setCapabilities: (id, p) => change(id, () => this.setCapabilities(id, p)),
          })
        } catch (error) {
          rollback()
          throw error
        }

        // 提交确认在释放串行锁前同步完成；只读裁决也要确认。防抖写仍由 flush 确认落盘。
        const committed = (): T => {
          opts?.onCommit?.()
          return result
        }
        // 导入批内重复、保留已验证书源仅查表，不为每条跳过的记录同步凭据或消耗落盘阈值。
        if (opts?.skipUnchanged === true && undo.length === 0 && removalCount === 0) return committed()
        // 两种提交点不能同批：一个已提交、另一个失败时无法用一次撤销同时保证。
        if (removalCount > 0 && (requiredWrites.size > 0 || legacyDeletions.size > 0)) {
          rollback()
          throw new Error('同一次 edit 不允许同时删除实体与变更凭据（提交点不同）')
        }
        const vault = this.vault
        // 凭据变更先判只读：只读时只撤销内存，绝不先抹业务 JSON 再撞 store。
        if ((requiredWrites.size > 0 || legacyDeletions.size > 0) && vault?.readOnly === true) {
          rollback()
          throw new CredentialStoreReadOnlyError(vault.degradedReason ?? '只读会话')
        }

        // 隔离名单也是属主记录。先确认名单，再提交主清单，最后才允许凭据层清理孤儿。
        if (removalCount > 0) {
          const writeQuarantine = (): Promise<void> =>
            writeJsonAtomic(quarantinePathOf(this.file), this.quarantined, { mode: 0o600, dirMode: 0o700 })
          let quarantineWritten = false
          try {
            if (this.quarantined.length !== quarantineCount) {
              await writeQuarantine()
              quarantineWritten = true
            }
            await this.forceWrite()
          } catch (e) {
            rollback()
            // 混合删除的主清单写失败时，用撤销后的原文恢复隔离名单。
            if (quarantineWritten) {
              try {
                await writeQuarantine()
              } catch (restoreError) {
                throw new AggregateError([e, restoreError], '书源清单写入失败，隔离清单也未能恢复', {
                  cause: restoreError,
                })
              }
            }
            throw e
          }
        }
        // 提交顺序与回滚口径住 `sources-commit.ts`（legacy 登出 / 凭据 sync / 元数据跳过）。
        const syncPending = { value: this.vaultSyncPending }
        await commitCredentialEdits({
          vault,
          legacy: this.legacy,
          legacyDeletions,
          requiredWrites,
          removalCount,
          rollback,
          forceWrite: () => this.forceWrite(),
          projection: () => this.credentialProjection(),
          syncPending,
        })
        this.vaultSyncPending = syncPending.value
        if (removalCount === 0 && legacyDeletions.size === 0) await this.scheduleWrite()
        return committed()
      } finally {
        releaseHold()
      }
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

  /** 先拒绝新编辑，再通过 flush 等齐已入队编辑（含凭据同步）及其清单写入。 */
  async dispose(): Promise<void> {
    this.disposed = true
    await this.flush()
  }

  /** 强制把当前内存快照落盘（删除/legacy 登出的提交点）。 */
  private async forceWrite(): Promise<void> {
    await this.scheduleWrite()
    await this.writer.flush(this.file)
  }

  private credentialProjection(): Map<string, SourceAuth | undefined> {
    return credentialProjectionOf(this.sources, this.quarantined, this.vault, quarantineRowId)
  }

  private scheduleWrite(): Promise<void> | undefined {
    // 惰性快照：防抖窗内被顶替的调度不付全表克隆 + 凭据解析的成本，真正落盘时才求值。
    return this.writer.schedule(this.file, () => this.persistedRows())
  }

  /** 等待全部待写落地（任务收尾 / 测试断言）；先等注册表锁尾，再等业务 writer 与凭据队列。 */
  async flush(): Promise<void> {
    await this.editTail
    // 两半都等到落地再抛：`Promise.all` 会在第一笔失败时提前 reject，断言方接着读盘会读到在途的旧文件。
    const settled = await Promise.allSettled([this.writer.flush(this.file), this.vault?.flush() ?? Promise.resolve()])
    for (const result of settled) if (result.status === 'rejected') throw result.reason
  }

  /** 落盘快照：**按条**剥 auth（口径住 `sources-commit.ts` 的 `persistedRowsOf`）。 */
  private persistedRows(): unknown[] {
    return persistedRowsOf(this.sources, this.vault, this.unparsed)
  }

  /** 调用方接住了 `edit` 的落盘失败、但仍要让收尾 `flush` 看见时，把失败移交 writer 的失败账；同一文件下一次写成功即清账（批量探针用）。 */
  retainWriteFailure(error: unknown): void {
    this.writer.retainFailure(this.file, error)
  }

  private get file(): string {
    return path.join(this.dir, 'sources.json')
  }

  // ── 只读面 ───────────────────────────────────────────────────────────

  /** 内部全量（service 内部用；对外走 toPublic）。活体引用，只读。 */
  list(): NovelSource[] {
    return this.sources
  }

  get(id: string): NovelSource | undefined {
    const index = this.byId.get(id)
    return index === undefined ? undefined : this.sources[index]
  }

  /** 按 id 取脚本侧会话键（baseUrl）：活源优先；隔离行在修复或显式删除前同样给出自己的 baseUrl。 */
  baseUrlOf(id: string): string | undefined {
    const live = this.get(id)
    if (live !== undefined) return live.baseUrl
    for (const row of this.quarantined) {
      if (quarantineRowId(row) !== id) continue
      const baseUrl = (row as Record<string, unknown>).baseUrl
      if (typeof baseUrl === 'string' && baseUrl !== '') return baseUrl
    }
    return undefined
  }

  /** 对外视图：显式字段组装，剥离 raw/rules/auth */
  toPublic(s: NovelSource): SourcePublic {
    const rows = loginUiOf(s.raw)
    // button 的 action 是源脚本，只服务端用；对外视图只留标签与类型
    const loginUi = rows?.map((r): LoginUiField => (r.type === 'button' ? { name: r.name, type: 'button' } : r))
    return {
      id: s.id,
      name: s.name,
      baseUrl: s.baseUrl,
      enabled: s.enabled,
      groups: s.groups,
      aiSearch: s.aiSearch === true,
      type: s.type,
      status: s.status,
      // 对外投影是会过 JSON 的载荷：这两格按需建键，不给 wire 类型补 `| undefined`（口径见 wire.ts 头注与 `ADR-0053`）。
      ...(s.statusDetail === undefined ? {} : { statusDetail: s.statusDetail }),
      importedAt: s.importedAt,
      ...(s.lastProbedAt === undefined ? {} : { lastProbedAt: s.lastProbedAt }),
      hasHeader: s.rules.header != null || s.rules.headerRule != null,
      hasAuth: !!s.auth,
      authExpired: s.auth?.expired ?? false,
      hasLoginUrl: s.rules.loginUrl !== null,
      ...(loginUi === undefined ? {} : { loginUi }),
      capabilities: capabilitiesOf(s),
    }
  }

  // ── 实现细节（tx 句柄绑定；不对外）────────────────────────────────────

  /** 只准收 ok:true 的 normalize 产物；id=uuid，status='unverified'。`aiSearch` 是用户偏好，新入库缺省关闭——不从 normalize 产物取。 */
  private add(result: NormalizeResult): NovelSource {
    if (!result.ok || !result.source) throw new Error('add 只收 ok 的 normalize 产物')
    const src: NovelSource = {
      id: randomUUID(),
      status: 'unverified',
      importedAt: Date.now(),
      aiSearch: false,
      // 新源按最小必要默认入库（显式落表：授权状态可审计，不靠读侧隐式补）
      capabilities: { ...DEFAULT_CAPABILITIES },
      ...result.source,
    }
    this.sources.push(src)
    this.indexSource(src, this.sources.length - 1)
    return src
  }

  /** 去重替换：原位 splice 保列表序，复用旧 id（书架/引用不断）；status 复位 unverified、importedAt 更新。`aiSearch` 跨重导入保留旧值——
   *  替换规则不等于撤销用户对 AI 搜索的选择。 */
  private replace(id: string, result: NormalizeResult): NovelSource {
    if (!result.ok || !result.source) throw new Error('replace 只收 ok 的 normalize 产物')
    const i = this.byId.get(id)
    if (i === undefined) throw new Error(`replace: 源不存在 ${id}`)
    const prev = this.sources[i]
    const importedAt = Math.max(Date.now(), (prev?.importedAt ?? 0) + 1)
    const src: NovelSource = {
      id,
      status: 'unverified',
      importedAt,
      aiSearch: prev?.aiSearch ?? false,
      ...result.source,
      // 重导入换的是规则，不是登录态：与 aiSearch / capabilities 同一口径，保留旧 auth。
      ...(prev?.auth === undefined ? {} : { auth: prev.auth }),
      // 重导入换的是规则，不是用户授予的权限：与 aiSearch 同一口径，保留旧表
      capabilities: normalizeCapabilities(prev?.capabilities),
    }
    this.sources[i] = src
    if (prev === undefined || dedupKey(prev.baseUrl) !== dedupKey(src.baseUrl)) this.reindex()
    return src
  }

  /** 批量删除：返回按 id 去重的实删数；未知 id 静默跳过、重复 id 幂等。隔离行同 id 一并移出（明确删除才真正清属主与凭据）。
   *  一次 removeAll + 一次合并落盘，替代逐删逐写的 N 次全量重写。 */
  private removeAll(ids: string[], undo: (() => void)[]): number {
    const doomed = new Set(ids)
    const removed = new Set<string>()
    for (let i = this.sources.length - 1; i >= 0; i--) {
      // 倒序 splice：就地删，保持 readonly 引用
      const victim = this.sources[i]
      if (victim !== undefined && doomed.has(victim.id)) {
        this.sources.splice(i, 1)
        removed.add(victim.id)
        undo.push(() => {
          this.sources.splice(i, 0, victim)
        })
        // 删除成功后不再保留坏凭据原文；失败回滚时连同原文一起恢复。
        const raw = this.unparsed.get(victim.id)
        if (raw !== undefined) {
          this.unparsed.delete(victim.id)
          undo.push(() => this.unparsed.set(victim.id, raw))
        }
      }
    }
    if (removed.size > 0) this.reindex()
    for (let i = this.quarantined.length - 1; i >= 0; i--) {
      const row = this.quarantined[i]
      const id = quarantineRowId(row)
      if (id === undefined || !doomed.has(id)) continue
      this.quarantined.splice(i, 1)
      undo.push(() => {
        this.quarantined.splice(i, 0, row)
      })
      removed.add(id)
    }
    return removed.size
  }

  /** 更新探针状态；probedAt 缺省取当前时间。返回是否找到。detail 缺省时清空旧 statusDetail——verified 不许残留上次 broken 的原因。
   *  `review` 是复核排期：`undefined` 不动旧值（「不写」）、`null` 删除（判定落定即清排期）、对象写入。 */
  private setStatus(
    id: string,
    status: SourceStatus,
    detail?: string,
    probedAt?: number,
    review?: ProbeReview | null,
  ): boolean {
    const s = this.get(id)
    if (!s) return false
    s.status = status
    if (detail !== undefined) s.statusDetail = detail
    else delete s.statusDetail
    if (review === null) delete s.probeReview
    else if (review !== undefined) s.probeReview = review
    s.lastProbedAt = probedAt ?? Date.now()
    return true
  }

  /** 启用/停用：停用 = 不参与聚合搜索（试跑/验证不受影响）。返回是否找到。 */
  private setEnabled(id: string, enabled: boolean): boolean {
    const s = this.get(id)
    if (!s) return false
    s.enabled = enabled
    return true
  }

  /** AI 搜索标记：与启停正交，只收窄 AI 工具面的参与集。返回是否找到 */
  private setAiSearch(id: string, aiSearch: boolean): boolean {
    const s = this.get(id)
    if (!s) return false
    s.aiSearch = aiSearch
    return true
  }

  /** 录入/更新登录态（auth 路由用）；auth=undefined 即清除。返回是否找到 */
  private setAuth(id: string, auth: SourceAuth | undefined): boolean {
    const s = this.get(id)
    if (!s) return false
    if (auth === undefined) delete s.auth
    else s.auth = auth
    return true
  }

  /** 能力 grant/revoke：只改 patch 里在场的位；写侧不校验枚举（读口已 400），这里仍过收敛兜底。 */
  private setCapabilities(id: string, patch: SourceCapabilityPatch): boolean {
    const s = this.get(id)
    if (!s) return false
    s.capabilities = applyCapabilityPatch(capabilitiesOf(s), patch)
    return true
  }
}

/**
 * 加载期归一：盘上的 `probing` 只可能是上次进程在探针中退出留下的瞬态（`probing` 会落盘，崩溃后按原样读回）。
 * 它不是站点结论，但也不能静默丢——归一为 `review` 并把 `nextAt` 置 0（立即排期复核），原因写进 detail。
 * **保留旧 `attempts`**：崩溃不重置已用复核轮数（否则崩溃一次就能把两轮上限清零）。
 * 幂等：只有一个方向的改写，收敛后第二次 load 不再标脏。
 */
function normalizeStoredProbe(s: NovelSource): boolean {
  if (s.status !== 'probing') return false
  const attempts = s.probeReview?.attempts ?? 0
  s.status = 'review'
  s.probeReview = { attempts, nextAt: 0 }
  s.statusDetail = '上次探针中断，待复核'
  return true
}

/** 加载期能力表收敛：缺字段/非法值一次写成最小必要默认并落盘；幂等（已是收敛形态则不动）。 */
function normalizeStoredCapabilities(s: NovelSource): boolean {
  const normalized = normalizeCapabilities(s.capabilities)
  const stored = s.capabilities
  if (stored !== undefined && sameCapabilities(stored, normalized)) return false
  s.capabilities = normalized
  return true
}

function sameCapabilities(stored: SourceCapabilities, normalized: SourceCapabilities): boolean {
  // 全表逐字段比（含 filesystem 与多余键）：只差一格也要写回收敛，否则手改的
  // `filesystem: "read"` / 未知键会留在盘上。按 unknown 视图比，避免类型把这一格收窄成 `'none'`。
  const raw: Record<keyof SourceCapabilities, unknown> = stored
  const keys = Object.keys(normalized) as Array<keyof SourceCapabilities>
  if (Object.keys(raw).length !== keys.length) return false
  return keys.every((key) => raw[key] === normalized[key])
}
