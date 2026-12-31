import { InvalidRequestError, SourceNotFoundError } from '../http/errors.js'
import { capabilitiesOf } from '../sources/capabilities.js'
import { loginUiOf } from '../sources/sources.js'
import type { SourceEdit, SourceRegistry } from '../sources/sources.js'
import { SourceIntake } from '../sources/intake.js'
import { SourceProber, probeSource } from '../sources/probe.js'
import type { ProbeOutcome, ProbeResult } from '../sources/probe.js'
import { SourceJobs } from '../local/import-job.js'
import { assertCanStart } from './lifecycle.js'
import type { ImportFile, JobState } from '../local/import-job.js'
import { withSourceRuntime } from '@dsh-novel/engine/source-runtime.js'
import { firstValue } from '../bridge.js'
import { parseCookieString } from '@dsh-novel/shared/cookies.js'
import type { NovelSource, SourceAuth } from '../types.js'
import type { NormalizeIssue } from '../sources/normalize.js'
import type { SourceRequest } from '../sources/source-request.js'
import type { ResolvedConfig } from '../../config.js'
import type {
  CancelReceipt,
  JobStarted,
  LoginActionReceipt,
  SourceCapabilities,
  SourceCapabilityPatch,
  SourcePublic,
} from '@dsh-novel/shared/wire.js'

/**
 * 书源域深模块：清单投影、写侧动词（启停 / AI 标记 / 能力授权 / 删源 / 登录态落盘）、
 * 导入任务、探针与登录脚本收在同一句柄后。判据是「未知 id 抛 SourceNotFoundError / 批量幂等 /
 * 删源顺手清脚本会话 / 卸载后拒绝新任务」——HTTP 与工具面只按需取用。
 */
export interface SourcesDomainDeps {
  registry: SourceRegistry
  sourceRequest: SourceRequest
  /** 探针与导入的预算读数（与搜索同源，避免同一源两处探针两个 verdict）。 */
  live: Pick<ResolvedConfig, 'searchTimeoutMs' | 'jsTimeoutMs'>
  /** 删源时清脚本侧会话（按 `baseUrl`）；缺省由装配方给 no-op。 */
  forgetSourceSession: (key: string) => void
  /** 共享卸载信号：卸载后拒绝再提交新的后台任务与探针。 */
  signal: AbortSignal
}

export interface ImportOutcome {
  sourceId: string | null
  name: string
  ok: boolean
  missing: NormalizeIssue[]
  warnings: NormalizeIssue[]
  probe: ProbeResult | null
  /** 按址去重命中（intake 入库规则，矩阵行 `k-import-dedup`）：同 baseUrl 已有可用源则保留已有条目、
   *  未新增，sourceId 给可用的那条（同步与任务两条路都必须去重，否则可重复入库）。 */
  dupSkipped?: boolean
}

/** run-login 的 outcome 判别联合：两条失败结局是**值**不是异常——路由翻成 400 / 422，文案主人在路由层。 */
export type LoginOutcome =
  | { kind: 'manual'; loginUrl: string } // URL 形态：不执行沙箱，回传 UI 开新 tab + cookie 录入
  | { kind: 'authed' } // JS 形态且产出登录态（已落盘 setAuth + persist）
  | { kind: 'no-login-url' } // 未声明 loginUrl（路由翻 400「该源未声明 loginUrl」）
  | { kind: 'empty-output' } // 脚本未 return 或为空产出（路由翻 422 LoginFailed）

/** runLogin 两条自卫 Error 的私有类型（未声明 loginUrl / URL 形态进沙箱）：前置判别已吸收，正常路径到不了。 */
class LoginScriptAbsentError extends Error {}

export class SourcesDomain {
  private readonly deps: SourcesDomainDeps
  private readonly prober: SourceProber
  private readonly jobs: SourceJobs

  constructor(deps: SourcesDomainDeps) {
    this.deps = deps
    this.prober = new SourceProber({
      registry: deps.registry,
      execute: (source, opts) =>
        probeSource(source, deps.sourceRequest, {
          timeoutMs: deps.live.searchTimeoutMs,
          jsTimeoutMs: deps.live.jsTimeoutMs,
          ...(opts.signal === undefined ? {} : { signal: opts.signal }),
        }),
    })
    this.jobs = new SourceJobs({ registry: deps.registry, prober: this.prober })
  }

  /** 书源对外投影列表（凭据红线：raw/rules/auth 不出服务层）。 */
  list(): SourcePublic[] {
    return this.deps.registry.list().map((s) => this.deps.registry.toPublic(s))
  }

  // ── 后台任务（导入 / 批量验证）────────────────────────────────────────

  /** 提交导入任务（运行中互斥由单任务槽裁决——JobRunningError 上抛，路由映射 409）。 */
  startImportJob(files: ImportFile[]): JobStarted {
    assertCanStart(this.deps.signal)
    return this.jobs.startImport(files)
  }

  /** 提交批量验证任务。 */
  startBatchProbeJob(ids: string[]): JobStarted {
    assertCanStart(this.deps.signal)
    return this.jobs.startBatchProbe(ids)
  }

  /** 当前/最近任务态（结果保留到下一个任务开始）。 */
  jobStatus(): JobState | null {
    return this.jobs.status()
  }

  cancelJob(jobId: string): CancelReceipt {
    return { cancelled: this.jobs.cancelRound(jobId, '用户取消了任务') }
  }

  cancelJobs(reason: string): void {
    this.jobs.cancel(reason)
  }

  drainJobs(): Promise<void> {
    return this.jobs.drain()
  }

  flushRegistry(): Promise<void> {
    return this.deps.registry.flush()
  }

  disposeRegistry(): Promise<void> {
    return this.deps.registry.dispose()
  }

  /** 单源启停：未知 id → 抛 SourceNotFoundError（路由面经 classify 拿 404，工具面不再预检）。 */
  async setEnabled(id: string, enabled: boolean): Promise<void> {
    const found = await this.deps.registry.edit((tx) => tx.setEnabled(id, enabled))
    if (!found) throw new SourceNotFoundError(id)
  }

  /** 启停批量：未知 id 静默跳过、重复 id 幂等；返回找到并写入的条数（含已在目标态的幂等重写——
   *  不是「实际变更数」）；一次 edit 一次合并落盘。 */
  async setEnabledMany(ids: string[], enabled: boolean): Promise<number> {
    return this.editMany(ids, (tx, id) => tx.setEnabled(id, enabled))
  }

  /** 单源 AI 搜索标记：与启停同一条存在性语义（未知 id 抛 SourceNotFoundError） */
  async setAiSearch(id: string, aiSearch: boolean): Promise<void> {
    const found = await this.deps.registry.edit((tx) => tx.setAiSearch(id, aiSearch))
    if (!found) throw new SourceNotFoundError(id)
  }

  /** 能力授权（grant/revoke）：未知 id 抛 SourceNotFoundError；回执是改完的整表，客户端据此热更。 */
  async setCapabilities(id: string, patch: SourceCapabilityPatch): Promise<SourceCapabilities> {
    const next = await this.deps.registry.edit((tx) => {
      if (!tx.setCapabilities(id, patch)) return null
      const s = this.deps.registry.get(id)
      return s === undefined ? null : capabilitiesOf(s)
    })
    if (next === null) throw new SourceNotFoundError(id)
    return next
  }

  /** 批量 AI 搜索标记：未知 id 静默跳过、重复 id 幂等；返回找到并写入的条数（同一口径见 setEnabledMany）。 */
  async setAiSearchMany(ids: string[], aiSearch: boolean): Promise<number> {
    return this.editMany(ids, (tx, id) => tx.setAiSearch(id, aiSearch))
  }

  /** 批量开关的同一口径：重复 id 幂等、未知 id 静默跳过，返回找到并写入的条数（一次 edit 一次落盘）。 */
  private async editMany(ids: string[], apply: (tx: SourceEdit, id: string) => boolean): Promise<number> {
    return this.deps.registry.edit((tx) => {
      let n = 0
      for (const id of new Set(ids)) if (apply(tx, id)) n++
      return n
    })
  }

  /** 删单源；不存在 → false。**缺席在本动词是幂等成功**（与更新路径把缺席翻成错误相对）。 */
  async removeSource(id: string): Promise<boolean> {
    return (await this.removeSources([id])) > 0
  }

  /** 同一配方取会话键、删源，等删除提交后才清会话。排队期间地址可能被重导入替换。 */
  async removeSources(ids: string[]): Promise<number> {
    const { registry } = this.deps
    const { keys, count } = await registry.edit(
      (tx) => {
        const keys = new Set<string>()
        for (const id of new Set(ids)) {
          const key = registry.baseUrlOf(id)
          if (key !== undefined) keys.add(key)
        }
        return { keys, count: tx.removeAll(ids) }
      },
      { skipUnchanged: true },
    )
    for (const key of keys) this.deps.forgetSourceSession(key)
    return count
  }

  /** 排队中的删除可能提交或回滚。只认锁内的命中，等值重写同样算成功。 */
  private async updateAuth(id: string, build: (prev: SourceAuth | undefined) => SourceAuth): Promise<void> {
    const found = await this.deps.registry.edit(
      (tx) => tx.updateAuth(id, (prev) => ({ ...build(prev), acquiredAt: Date.now() })),
      { skipUnchanged: true },
    )
    if (!found) throw new SourceNotFoundError(id)
  }

  /** cookie 录入（auth 路由的录入形态）：acquiredAt 由门面盖章——调用方不再手拼 SourceAuth */
  async saveAuth(
    id: string,
    cookies: Record<string, string>,
    headers?: Record<string, string>,
    loginInfo?: Record<string, string>,
  ): Promise<void> {
    return this.updateAuth(id, () => ({
      cookies,
      ...(headers === undefined ? {} : { headers }),
      ...(loginInfo === undefined ? {} : { loginInfo }),
    }))
  }

  /** loginUi 表单录入：只更新 loginInfo，保留既有 cookie/header（不拿空 cookie 覆盖登录态）。 */
  async saveLoginInfo(id: string, loginInfo: Record<string, string>): Promise<void> {
    return this.updateAuth(id, (prev) => ({
      cookies: prev?.cookies ?? {},
      ...(prev?.headers === undefined ? {} : { headers: prev.headers }),
      loginInfo,
    }))
  }

  // ── 导入与探针 ───────────────────────────────────────────────────────

  /** 对象或数组 → 逐条导入（数组项独立 try/catch，单条炸不拖垮整批）。 */
  async importSource(raw: unknown): Promise<ImportOutcome[]> {
    const items = Array.isArray(raw) ? raw : [raw]
    const intake = new SourceIntake(this.deps.registry)
    const out: ImportOutcome[] = []
    for (const item of items) {
      try {
        out.push(await this.projectIntake(intake, item))
      } catch (e) {
        out.push({
          sourceId: null,
          name: '(未命名)',
          ok: false,
          missing: [{ field: '(异常)', message: String(e) }],
          warnings: [],
          probe: null,
        })
      }
    }
    if (items.length > 1) await this.deps.registry.flush()
    return out
  }

  /** 单对象：交 SourceIntake 入库（normalize → 按址去重 → add/replace）；不探针。 */
  async importOne(raw: unknown): Promise<ImportOutcome> {
    return this.projectIntake(new SourceIntake(this.deps.registry), raw)
  }

  private async projectIntake(intake: SourceIntake, raw: unknown): Promise<ImportOutcome> {
    const d = await intake.intake(raw)
    switch (d.kind) {
      case 'failed':
        return { sourceId: null, name: d.name, ok: false, missing: d.missing, warnings: d.warnings, probe: null }
      case 'skipped':
        return {
          sourceId: d.existing?.id ?? null,
          name: d.name,
          ok: true,
          dupSkipped: true,
          missing: [],
          warnings: d.warnings,
          probe: null,
        }
      case 'added':
      case 'replaced':
        return { sourceId: d.source.id, name: d.source.name, ok: true, missing: [], warnings: d.warnings, probe: null }
    }
  }

  /** 探针已有源：托管入口（状态迁移 / 源操作帧 / 取消回退 / 写盘失败策略都归 SourceProber）。 */
  async probe(id: string, opts?: { signal?: AbortSignal }): Promise<ProbeOutcome> {
    assertCanStart(this.deps.signal)
    const run = await this.prober.probe(id, {
      ...(opts?.signal === undefined ? {} : { signal: opts.signal }),
      // 写盘失败直接上抛给调用方，不往 writer 重复记账（避免后续 flush / shutdown 再抛同一笔错）。
      retainWriteError: false,
    })
    if (run === null) throw new SourceNotFoundError(id)
    // 写盘失败在旧口径是抛给调用方：状态已在内存落定，磁盘失败仍须响亮。
    if (run.writeError !== undefined) {
      throw run.writeError instanceof Error ? run.writeError : new Error('探针结果落盘失败')
    }
    return run.outcome
  }

  // ── 登录脚本 ─────────────────────────────────────────────────────────

  /** loginUrl JS 形态：沙箱执行取 cookie 串，解析并提交登录态，空产出不算登录。 */
  private async runLogin(id: string): Promise<boolean> {
    const s = this.requireSource(id)
    const loginUrl = s.rules.loginUrl
    if (loginUrl === null) throw new LoginScriptAbsentError(`源「${s.name}」未声明 loginUrl`)
    if (/^https?:\/\//i.test(loginUrl))
      throw new LoginScriptAbsentError(`源「${s.name}」的登录地址是 URL，不是 JS 登录脚本`)
    const v = await withSourceRuntime(() =>
      this.deps.sourceRequest.evalFor(s).evaluate('@js:' + stripLoginPrefix(loginUrl), { baseUrl: s.baseUrl }),
    )
    const cookies = parseCookieString(firstValue(v, 'rule') ?? '')
    if (Object.keys(cookies).length === 0) return false
    await this.updateAuth(id, (prev) => ({
      cookies,
      ...(prev?.headers === undefined ? {} : { headers: prev.headers }),
      ...(prev?.loginInfo === undefined ? {} : { loginInfo: prev.loginInfo }),
    }))
    return true
  }

  /** `loginUi` 按钮动作：绝对 URL 回传 UI；其余拼 loginUrl 脚本后执行，`result` 绑定 loginInfo。 */
  async runLoginAction(id: string, name: string): Promise<LoginActionReceipt> {
    const s = this.requireSource(id)
    const row = (loginUiOf(s.raw) ?? []).find((r) => r.type === 'button' && r.name === name)
    if (row === undefined || row.type !== 'button') {
      throw new InvalidRequestError(`源「${s.name}」没有名为「${name}」的登录按钮`)
    }
    const action = row.action.trim()
    if (/^https?:\/\//i.test(action)) return { mode: 'external', url: action }
    const loginUrl = s.rules.loginUrl
    const loginJs = loginUrl === null || /^https?:\/\//i.test(loginUrl) ? '' : stripLoginPrefix(loginUrl)
    const code = loginJs === '' ? action : `${loginJs}\n${action}`
    await withSourceRuntime(() =>
      this.deps.sourceRequest.evalFor(s).runScript(code, {
        baseUrl: s.baseUrl,
        facet: 'rule',
        resultMap: s.auth?.loginInfo ?? {},
        loc: { segmentIndex: 0, segmentRaw: action },
        scriptForm: true,
      }),
    )
    return { mode: 'script' }
  }

  private loginPlan(id: string): { mode: 'manual'; loginUrl: string } | { mode: 'js' } | null {
    const s = this.requireSource(id)
    const loginUrl = s.rules.loginUrl
    if (loginUrl === null) return null
    return /^https?:\/\//i.test(loginUrl) ? { mode: 'manual', loginUrl } : { mode: 'js' }
  }

  /** run-login 深动词：未声明 → no-login-url、空产出 → empty-output；manual 形态不碰沙箱。 */
  async login(id: string): Promise<LoginOutcome> {
    const plan = this.loginPlan(id)
    if (plan === null) return { kind: 'no-login-url' }
    if (plan.mode === 'manual') return { kind: 'manual', loginUrl: plan.loginUrl }
    try {
      return (await this.runLogin(id)) ? { kind: 'authed' } : { kind: 'empty-output' }
    } catch (e) {
      if (e instanceof LoginScriptAbsentError) return { kind: 'no-login-url' }
      throw e
    }
  }

  private requireSource(id: string): NovelSource {
    const s = this.deps.registry.get(id)
    if (s === undefined) throw new SourceNotFoundError(id)
    return s
  }
}

/** `<js>…</js>` 与 `@js:` 两种登录脚本前缀的唯一切法。 */
function stripLoginPrefix(raw: string): string {
  const t = raw.trim()
  const lower = t.toLowerCase()
  if (lower.startsWith('<js>') && lower.endsWith('</js>')) return t.slice(4, -5)
  if (/^@js:/i.test(t)) return t.slice(4)
  return t
}
