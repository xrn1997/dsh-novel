import { randomUUID } from 'node:crypto'
import { JobRunningError } from '../http/errors.js'
import { SourceIntake } from '../sources/intake.js'
import { settleTerminal } from '../jobs/job-holder.js'
import type { JobOutcomeStatus } from '../jobs/job-holder.js'
import { abortProbe, applyProbeResult, beginProbe, reviewDueOf } from '../sources/probe.js'
import type { ProbeOutcome, ProbeResult } from '../sources/probe.js'
import type { SourceRegistry } from '../sources/sources.js'
import type { NovelSource } from '../types.js'

/**
 * 书源后台任务：导入/批量验证跑在服务端进程内，单任务槽——运行中互斥、结束后结果保留。任务态只在内存：DSH 重启即丢，但源已按批
 * 落盘不丢数据——导入幂等可重跑，不做任务持久化。任务不登记宿主 `ctx.jobs`：它们由插件 UI 触发、没有会话归属；
 * 状态、取消与终态都只在本持有者（`job-holder.ts` 只提供终态机械）。
 */
/** JobState/JobIssue 定义在 wire 契约（packages/shared/src/wire.ts）；此处 re-export 保持 import 路径可用 */
export type { JobState, JobIssue } from '@dsh-novel/shared/wire.js'
import type { JobIssue, JobStarted, JobState } from '@dsh-novel/shared/wire.js'

export type JobKind = JobState['kind']
export type ImportFile = { name: string; text: string }

/** 类住在错误分类学单点（errors.ts）；re-export 保持既有 import 路径可用 */
export { JobRunningError }

const ISSUE_CAP = 200

/** JSON.parse 的产物按数组读：`Array.isArray` 只收窄成 `any[]`，这里换成 `unknown[]` 的类型谓词，边界判形只做一次。 */
function isUnknownArray(v: unknown): v is unknown[] {
  return Array.isArray(v)
}
const PROBE_CONCURRENCY = 5
// 落盘粒度归注册表（edit 合并写，调度归 createDebouncedWriter 的阈值强制落盘 + 尾沿防抖）——任务运行器不认识 persist 节流常量。

export class SourceJobs {
  private current: JobState | null = null
  /** 已请求停止的任务 id 与原因：协作式收手在下一个检查点生效；只对当前任务有效，换任务即清。 */
  private cancelState: { id: string; reason: string } | null = null
  /** 保留运行器原始 promise，卸载收尾可以观察到落盘失败。 */
  private running: Promise<void> = Promise.resolve()
  private readonly deps: {
    registry: SourceRegistry
    probe(source: NovelSource): Promise<ProbeResult>
    now?: () => number
    uuid?: () => string
  }

  constructor(deps: {
    registry: SourceRegistry
    probe(source: NovelSource): Promise<ProbeResult>
    now?: () => number
    uuid?: () => string
  }) {
    this.deps = deps
  }

  status(): JobState | null {
    return this.current
  }

  startImport(files: ImportFile[]): JobStarted {
    const state = this.begin('import')
    return this.track(state, this.runImport(state, files))
  }

  startBatchProbe(ids: string[]): JobStarted {
    const state = this.begin('batch-probe')
    state.total = ids.length
    return this.track(state, this.runBatchProbe(state, ids))
  }

  private track(state: JobState, running: Promise<void>): JobStarted {
    this.running = running
    void running.catch((e: unknown) => {
      this.fail(state, e instanceof Error ? e.message : String(e))
    })
    return { jobId: state.id }
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  /** 停止当前任务（不看 id，供卸载用）：返回是否真有个在跑且尚未请求停止的轮次；实际收手发生在下一个检查点。 */
  cancel(reason = '已取消'): boolean {
    const state = this.current
    if (state === null || state.phase !== 'running' || this.cancelled(state)) return false
    state.stopRequested = true
    this.cancelState = { id: state.id, reason }
    return true
  }

  /** 按 id 停止：只受理读面正在展示且尚未请求停止的那一任务；换任务后的迟到回执不误伤新任务。 */
  cancelRound(jobId: string, reason = '用户取消了任务'): boolean {
    const state = this.current
    if (state === null || state.phase !== 'running' || state.id !== jobId || this.cancelled(state)) return false
    state.stopRequested = true
    this.cancelState = { id: jobId, reason }
    return true
  }

  /** 只等调用时在途的任务，收尾失败向卸载方报告，空闲不重报历史失败。 */
  async drain(): Promise<void> {
    if (this.current?.phase === 'running') await this.running
  }

  /** 收尾的三处写口（done / fail / cancel）集中在这里：终态经 `job-holder` 的 `settleTerminal`。 */
  private settle(state: JobState, status: JobOutcomeStatus, error?: string): void {
    settleTerminal(state, { status, ...(error === undefined ? {} : { error }) }, this.now())
  }

  private fail(state: JobState, error: string): void {
    this.settle(state, 'failed', error)
  }

  /** 是否已请求收手（协作式：在途网络请求不打断，只拦下一条）。 */
  private cancelled(state: JobState): boolean {
    return this.cancelState?.id === state.id
  }

  /** 取消结算：已落盘后再把终态记成取消（保留首次取消原因）。wire 的 `phase` 不设 'killed'（`ADR-0018` 否过）：
   *  终态仍是 `failed`，取消另走 `cancelled` 位——界面据此说「已停止」而不是报错。 */
  private settleCancelled(state: JobState): void {
    const reason = this.cancelState?.id === state.id ? this.cancelState.reason : '已取消'
    state.cancelled = true
    this.settle(state, 'killed', `任务已取消：${reason}`)
  }

  /** 取消落地点：已入库/已验证的结果一律保留，只等齐落盘后收工。 */
  private cancelledOut(state: JobState): Promise<void> {
    return this.deps.registry.flush().then(() => {
      this.settleCancelled(state)
    })
  }

  private begin(kind: JobKind): JobState {
    if (this.current !== null && this.current.phase === 'running') throw new JobRunningError(this.current)
    this.cancelState = null
    const state: JobState = {
      id: (this.deps.uuid ?? randomUUID)(),
      kind,
      phase: 'running',
      total: 0,
      done: 0,
      stopRequested: false,
      cancelled: false,
      counts: { ok: 0, failed: 0, dupSkipped: 0, replaced: 0, review: 0 },
      issues: [],
      fileErrors: [],
      startedAt: this.now(),
    }
    this.current = state
    return state
  }

  private issue(state: JobState, kind: JobIssue['kind'], name: string, detail: string): void {
    if (state.issues.length < ISSUE_CAP) state.issues.push({ kind, name, detail })
  }

  /**
   * 导入：逐文件 parse（坏文件记 fileErrors 继续）→ 逐条交 SourceIntake 入库（入库规则唯一实现在 intake.ts，本方法只把 IntakeDecision
   * 映射成任务词汇：counts 与 issues）。逐条落库；**导入不探针**——验证归批量验证任务；任务末 flush 等齐落盘。
   */
  private async runImport(state: JobState, files: ImportFile[]): Promise<void> {
    const items: unknown[] = []
    for (const f of files) {
      let parsed: unknown
      try {
        parsed = JSON.parse(stripBom(f.text))
      } catch {
        state.fileErrors.push({ file: f.name, error: 'JSON 解析失败' })
        continue
      }
      if (isUnknownArray(parsed)) items.push(...parsed)
      else items.push(parsed)
    }
    state.total = items.length
    const intake = new SourceIntake(this.deps.registry)
    for (const item of items) {
      if (this.cancelled(state)) return this.cancelledOut(state) // 协作式收手：已入库的保留
      const d = await intake.intake(item)
      switch (d.kind) {
        case 'failed':
          state.counts.failed++
          this.issue(
            state,
            'failed',
            d.name,
            d.missing.map((m) => `${m.field}：${m.message}`).join('；') || 'normalize 失败',
          )
          break
        case 'added':
          state.counts.ok++
          break
        case 'replaced':
          state.counts.replaced++
          this.issue(
            state,
            'replaced',
            d.source.name,
            d.clearedRest > 0 ? '已替换旧源（同地址其余条目一并清除）' : '已替换旧源',
          )
          break
        case 'skipped':
          state.counts.dupSkipped++
          this.issue(
            state,
            'dup',
            d.name,
            d.reason === 'batch'
              ? '重复跳过：与批内前一条同地址'
              : `重复跳过：与已有可用源同地址（${d.existing?.name ?? '?'}）`,
          )
          break
      }
      state.done++
    }
    await this.deps.registry.flush() // 任务完成 / 取消 ⇒ 结果已落盘（落盘先于终态）
    if (this.cancelled(state)) this.settleCancelled(state)
    else this.settle(state, 'completed')
  }

  /**
   * 批量验证：有效 id 并发 5 路探针（对齐 searchParallel 口径）。单条失败即结果（broken/异常记 counts）不中断。落盘粒度归注册表（阈值强制
   * 落盘 + 尾沿防抖），任务运行器这里没有「每 N 条 persist」的常量。
   */
  private async runBatchProbe(state: JobState, ids: string[]): Promise<void> {
    const valid: string[] = []
    const seen = new Set<string>()
    for (const id of ids) {
      if (seen.has(id)) continue
      seen.add(id)
      if (this.deps.registry.get(id) === undefined) {
        this.issue(state, 'failed', id, '源不存在（已跳过）')
      } else valid.push(id)
    }
    state.total = valid.length
    let cursor = 0
    const worker = async (): Promise<void> => {
      for (;;) {
        if (this.cancelled(state)) return // 协作式收手：取下一条前查一次
        const i = cursor++
        const id = valid[i]
        // 取不到即游标已过表尾（与 `i >= valid.length` 同一条出口），不把 undefined 喂给下游；这行同时是 noUncheckedIndexedAccess 下的类型窄化。
        if (id === undefined) return
        // 重查：任务运行期间源可能被删——取不到就点名跳过，不产生 TypeError 垃圾失败。
        const s = this.deps.registry.get(id)
        if (s === undefined) {
          this.issue(state, 'failed', id, '源不存在（运行中被删除，已跳过）')
          state.done++
          continue
        }
        // 复核退避门：未到期（或已停排期）的 review 源跳过——不调 probe、不写状态、不计 failed，只留一条任务读数。
        // 两档文案分开：未到时间 = 等下一轮；`nextAt=null` = 两轮用尽，需人工显式单源探针恢复。显式单源探针不看这条。
        if (!reviewDueOf(s, this.now())) {
          const halted = s.probeReview?.nextAt === null
          const why = halted ? '复核两轮未成，已停自动排期（用单源显式探针恢复）' : '复核退避未到，本轮跳过'
          this.issue(state, 'warning', s.name, why)
          state.counts.review++ // 跳过那格也进 review 槽：本轮就没复核成
          state.done++
          continue
        }
        // 先在同步 recipe 里写 probing 并拿回上次结论快照：写回分档读的是**快照**（注册表里此时只剩 probing），
        // 取消/抛错也靠它退回，不留瞬态。
        const prev = await beginProbe(this.deps.registry, id)
        let r: ProbeResult
        try {
          r = await this.deps.probe(s)
        } catch (e) {
          // 半截探针不是站点结论：先回退上次结论（abortProbe 只撤自己这代的 probing），再按既有口径记这一家失败。
          await abortProbe(this.deps.registry, id, prev)
          state.counts.failed++
          this.issue(state, 'failed', s.name, e instanceof Error ? e.message : String(e))
          state.done++
          continue
        }
        // `applyProbeResult` 会把落盘失败如实抛（`ADR-0011` / `ADR-0013`）：这里把失败移交注册表（retainWriteFailure），
        // 收尾 flush 会如实抛，只补一条任务读数——磁盘侧事实不进站点判据。
        let outcome: ProbeOutcome | undefined
        try {
          outcome = await applyProbeResult(this.deps.registry, id, r, prev)
        } catch (e) {
          this.deps.registry.retainWriteFailure(e)
          this.issue(
            state,
            'warning',
            s.name,
            `探针结果落盘失败（${errCode(e)}）：状态还只在内存里，等收尾 flush 或下一次写重试`,
          )
        }
        // 落定状态读取：写回成功读 outcome；「源已被替换」时 outcome.status=null（这一发不写状态），
        // 跳过计数与状态类读数，只留一条任务 warning——旧 verdict 不属于新规则，不许冒充它的结论。
        if (outcome?.skipped === 'source-replaced') {
          this.issue(state, 'warning', s.name, '源已被替换（同址重导入），这一发探针不适用')
          state.done++
          continue
        }
        // 写回失败从内存取（recipe 已落定、只是没落盘）。
        const finalStatus = outcome?.status ?? this.deps.registry.get(id)?.status ?? 'unverified'
        // 读数按**落定状态**分档：review 是「待复核」不是失败（failed 只给 broken）；verified 沿用结论同样不算失败。
        if (r.ok) state.counts.ok++
        else {
          const code = r.error?.code ?? 'Error'
          const message = r.error?.message ?? '探针未通过'
          if (finalStatus === 'broken') {
            state.counts.failed++
            this.issue(state, 'failed', s.name, message)
          } else if (finalStatus === 'review') {
            state.counts.review++
            this.issue(state, 'warning', s.name, `待复核（${code}）：${message}`)
          } else if (finalStatus === 'verified') {
            this.issue(state, 'warning', s.name, `沿用上次可用结论（网络类失败，${code}）：${message}`)
          } else {
            this.issue(state, 'warning', s.name, `探针未落定（${code}）：${message}`)
          }
        }
        state.done++
      }
    }
    await Promise.all(Array.from({ length: Math.min(PROBE_CONCURRENCY, Math.max(valid.length, 1)) }, worker))
    await this.deps.registry.flush() // 任务完成 / 取消 ⇒ 结果已落盘（落盘先于终态）
    if (this.cancelled(state)) this.settleCancelled(state)
    else this.settle(state, 'completed')
  }
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/** 错误码读数（`code` 不在场就说不在场，不猜）：探针的 broken 标注与状态落盘失败的标注共用这一份。 */
function errCode(e: unknown): string {
  const raw = e instanceof Error && 'code' in e ? e.code : undefined
  return typeof raw === 'string' ? raw : 'Error'
}
