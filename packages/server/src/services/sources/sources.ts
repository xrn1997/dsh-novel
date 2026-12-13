import { z } from 'zod'
import { SOURCE_STATUSES } from '@dsh-novel/shared/wire.js'
import { promises as fs } from 'node:fs'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { NovelSource, ProbeReview, SourceAuth, SourceStatus } from '../types.js'
import type { NormalizeResult } from './normalize.js'
import { rehydrateStoredSource } from './normalize.js'
import { applyCapabilityPatch, capabilitiesOf, DEFAULT_CAPABILITIES, normalizeCapabilities } from './capabilities.js'
import type { SourceCapabilities, SourceCapabilityPatch } from './capabilities.js'
import {
  backupPathOf,
  CorruptJsonError,
  createDebouncedWriter,
  PERSIST_WINDOW_MS,
  quarantinePathOf,
  readJson,
  writeJsonAtomic,
} from '../cache/storage.js'
import { log } from '../http/log.js'

/**
 * 书源对外视图：**绝不含 raw / rules / auth**——凭据与原文只落盘，不出现在服务层对外返回值。hasHeader/hasAuth/authExpired 只给
 * 布尔状态位；形状定义在 wire 契约，此处 re-export 保持 import 路径可用。
 */
export type { SourcePublic } from '@dsh-novel/shared/wire.js'
import type { LoginUiField, LoginUiText, SourcePublic } from '@dsh-novel/shared/wire.js'

/** edit 的变更句柄：注册表的 mutator 只有这一套；它们只在 edit 的 recipe 内可用——变更与落盘不可分。 */
export interface SourceEdit {
  add(result: NormalizeResult): NovelSource
  replace(id: string, result: NormalizeResult): NovelSource
  remove(id: string): boolean
  removeAll(ids: string[]): number
  /** `review` 第 5 参：`undefined` 不动旧排期、`null` 删除、对象写入（判定落定清排期的唯一入口） */
  setStatus(id: string, status: SourceStatus, detail?: string, probedAt?: number, review?: ProbeReview | null): boolean
  setEnabled(id: string, enabled: boolean): boolean
  setAiSearch(id: string, aiSearch: boolean): boolean
  setAuth(id: string, auth: SourceAuth | undefined): boolean
  /** 授权位合并：只写 patch 里在场的位，返回是否找到该源（能力表本身归 `capabilities.ts`） */
  setCapabilities(id: string, patch: SourceCapabilityPatch): boolean
}

/** 合并落盘阈值：累计 N 次变更强制写一次（计数跨定时器/flush 写累计，阈值触发才复位）。export 只为测试按它对齐第 N 次变更。 */
export const PERSIST_EVERY = 20

/**
 * 书源注册表：加载 / 变更（edit 原子入口）/ 只读投影 / 合并落盘。落盘是内部事务，不是调用方的纪律——interface 上没有 persist。
 */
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

const credentials = z.record(z.string(), z.string())
const storedSource = z.object({
  id: z.string().min(1),
  name: z.string(),
  baseUrl: z.string(),
  importedAt: z.number(),
  status: z.enum(SOURCE_STATUSES),
  groups: z.array(z.string()).optional(),
  enabled: z.boolean().optional(),
  rules: z.record(z.string(), z.unknown()),
  auth: z
    .object({
      cookies: credentials,
      headers: credentials.optional(),
      loginInfo: credentials.optional(),
      acquiredAt: z.number().optional(),
      expired: z.boolean().optional(),
    })
    .optional(),
})

export class SourceRegistry {
  /** 落盘调度只住 writer：注册表只排写（调用 schedule）与等 flush，不另持 timer/chain。 */
  private readonly writer: ReturnType<typeof createDebouncedWriter>
  private readonly byId = new Map<string, NovelSource>()
  private readonly dir: string
  private readonly sources: NovelSource[]

  private constructor(dir: string, sources: NovelSource[]) {
    this.dir = dir
    this.sources = sources
    this.writer = createDebouncedWriter(PERSIST_WINDOW_MS, { threshold: PERSIST_EVERY })
    for (const source of sources) this.byId.set(source.id, source)
  }

  /** dir = novel 根；sources.json **缺失** → 空表（首启常态）；**结构损坏**（非 JSON / 非数组）→ CorruptJsonError 响亮失败
   *  （绝不折叠成空表——下一次 edit 会覆盖整文件）。**单行形状不合法 / id 重复** → 该行隔离到 `.invalid.json`，
   *  合法行继续加载（失败半径只到那一行）；全部行都读不出时仍整份拒收并留 `.bak`，避免空表被下一次写覆盖。
   *  存量收敛的逐字段机械住 `normalize.rehydrateStoredSource`；这里只触发一次并落盘。 */
  static async load(dir: string): Promise<SourceRegistry> {
    const file = path.join(dir, 'sources.json')
    const rows = await readJson<unknown[]>(file, [], (raw) => {
      if (!Array.isArray(raw)) throw new Error('sources.json 顶层必须是数组')
    })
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
    if (rejected.length > 0) {
      const quarantine = quarantinePathOf(file)
      await writeJsonAtomic(quarantine, rejected)
      if (sources.length === 0) {
        // 备份失败不盖过整份拒收的响亮错误，但留痕（隔离文件已保住坏行原文）。
        await fs.copyFile(file, backupPathOf(file)).catch((e: unknown) => {
          log.warn(`sources.json 全损备份失败（${backupPathOf(file)}）：${e instanceof Error ? e.message : String(e)}`)
        })
        throw new CorruptJsonError(file, new Error(`${rejected.length} 条书源均无法读取（已隔离到 ${quarantine}）`))
      }
      log.error(
        `sources.json 有 ${rejected.length} 条书源无法读取，已隔离到 ${quarantine}；其余 ${sources.length} 条继续加载`,
      )
    }
    let changed = rejected.length > 0
    for (const s of sources) {
      if (rehydrateStoredSource(s)) changed = true
      if (normalizeStoredProbe(s)) changed = true
      if (normalizeStoredCapabilities(s)) changed = true
    }
    const reg = new SourceRegistry(dir, sources)
    if (changed) {
      await reg.scheduleWrite() // flush 只处理挂起写；迁移后的内存必须先 schedule 成待写
      await reg.flush() // 迁移即落盘：脏数据一次收敛，不每次重算
    }
    return reg
  }

  // ── 变更面（唯一入口）────────────────────────────────────────────────

  /** 原子变更：recipe 同步执行（事件循环下一次 edit 内的多步变更对外不可分割），返回 recipe 的值；recipe 抛错 → edit reject。落盘由内部
   *  合并调度——累计 ≥PERSIST_EVERY 的那次 edit 会**等写落地**，否则 100ms 尾沿防抖；需要立即持久用 flush()。 */
  async edit<T>(recipe: (tx: SourceEdit) => T): Promise<T> {
    // 仅记录本次写过的行。更新只替换顶层字段，逆序撤销时保留列表和行的活体身份。
    const undo: (() => void)[] = []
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
    let result: T
    try {
      result = recipe({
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
        remove: (id) => this.removeAll([id], undo) > 0,
        removeAll: (ids) => this.removeAll(ids, undo),
        setStatus: (id, s, d, p, r) => change(id, () => this.setStatus(id, s, d, p, r)),
        setEnabled: (id, e) => change(id, () => this.setEnabled(id, e)),
        setAiSearch: (id, e) => change(id, () => this.setAiSearch(id, e)),
        setAuth: (id, a) => change(id, () => this.setAuth(id, a)),
        setCapabilities: (id, p) => change(id, () => this.setCapabilities(id, p)),
      })
    } catch (error) {
      for (const revert of undo.reverse()) revert()
      this.byId.clear()
      for (const source of this.sources) this.byId.set(source.id, source)
      throw error
    }
    await this.scheduleWrite()
    return result
  }

  private scheduleWrite(): Promise<void> | undefined {
    return this.writer.schedule(this.file, this.sources)
  }

  /** 等待全部待写落地（任务收尾 / 测试断言）；排到静默、失败如实抛——合同归 writer 一份。 */
  async flush(): Promise<void> {
    return this.writer.flush(this.file)
  }

  /** 调用方接住了 `edit` 的落盘失败、但仍要让收尾 `flush` 看见时，把失败移交 writer 的失败账；同一文件下一次写成功即清账（批量探针用）。 */
  retainWriteFailure(error: unknown): void {
    this.writer.retainFailure(this.file, error)
  }

  private get file(): string {
    return path.join(this.dir, 'sources.json')
  }

  // ── 只读面 ───────────────────────────────────────────────────────────

  /** 内部全量（service 内部用；对外走 toPublic）。活体引用：import-job 的地址索引依赖其做状态判定 */
  list(): NovelSource[] {
    return this.sources
  }

  get(id: string): NovelSource | undefined {
    return this.byId.get(id)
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
    this.byId.set(src.id, src)
    return src
  }

  /** 去重替换：原位 splice 保列表序，复用旧 id（书架/引用不断）；status 复位 unverified、importedAt 更新。`aiSearch` 跨重导入保留旧值——
   *  替换规则不等于撤销用户对 AI 搜索的选择。 */
  private replace(id: string, result: NormalizeResult): NovelSource {
    if (!result.ok || !result.source) throw new Error('replace 只收 ok 的 normalize 产物')
    const i = this.sources.findIndex((s) => s.id === id)
    if (i < 0) throw new Error(`replace: 源不存在 ${id}`)
    const prev = this.sources[i]
    const importedAt = Math.max(Date.now(), (prev?.importedAt ?? 0) + 1)
    const src: NovelSource = {
      id,
      status: 'unverified',
      importedAt,
      aiSearch: prev?.aiSearch ?? false,
      ...result.source,
      // 重导入换的是规则，不是用户授予的权限：与 aiSearch 同一口径，保留旧表
      capabilities: normalizeCapabilities(prev?.capabilities),
    }
    this.sources[i] = src
    this.byId.set(src.id, src)
    return src
  }

  /** 批量删除：返回实删数；未知 id 静默跳过、重复 id 幂等。一次 removeAll + 一次合并落盘，替代逐删逐写的 N 次全量重写。 */
  private removeAll(ids: string[], undo: (() => void)[]): number {
    const doomed = new Set(ids)
    const before = this.sources.length
    for (let i = this.sources.length - 1; i >= 0; i--) {
      // 倒序 splice：就地删，保持 readonly 引用
      const victim = this.sources[i]
      if (victim !== undefined && doomed.has(victim.id)) {
        this.sources.splice(i, 1)
        this.byId.delete(victim.id)
        undo.push(() => {
          this.sources.splice(i, 0, victim)
        })
      }
    }
    return before - this.sources.length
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
