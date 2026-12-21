import { useEffect, useRef } from 'react'
import { apiGet, apiSend, describeError } from './api.js'
import { zhTranslate, type CopyKey, type Translate } from '../copy/index.js'
import { createStore, useStore } from './store.js'
import {
  bodies,
  ROUTES,
  type CancelReceipt,
  type JobEnvelope,
  type JobIssue,
  type JobStarted,
  type JobState,
} from '@dsh-novel/shared/wire.js'
import { createJobChannel } from './job-channel.js'
import { STATUS_POLL_MS } from './util.js'

/**
 * 后台任务面：导入/批量验证跑在服务端，客户端只是提交者与观察者——关设置、切界面、刷新页面都不影响任务。
 * 常驻状态层（`shell.overlay`）单实例轮询，结果写进本模块的任务镜像，视图环内的消费者只读镜像。
 * 轮询仪式住 `client/app/job-channel.ts` 的纯轮询那一路；本模块只交取数与镜像写入。任务面这一条
 * **没有身份、没有终态即停**：读面抖动只如实置 `stale`，不把「这一拍没读到」当成任务结束了。
 * 空闲（无任务 / 终态）时退避到 30s，页面隐藏时同样降到 30s；恢复可见立即重拉，不让后台标签页
 * 空转，也不让切回前台时等满一拍。 */
const IDLE_QUICK_TICKS = 4
const IDLE_MAX_POLL_MS = 30_000
const HIDDEN_POLL_MS = 30_000

export async function startImportJob(files: Array<{ name: string; text: string }>): Promise<JobStarted> {
  const started = await apiSend<JobStarted>(ROUTES.sourcesImport, bodies.import(files))
  refreshJob()
  return started
}

export async function startBatchProbeJob(ids: string[]): Promise<JobStarted> {
  return apiSend<JobStarted>(ROUTES.sourcesBatchProbe, bodies.ids(ids))
}

/** 停止书源任务的客户端写口依赖（运行卡里的「停止」钮与测试共用一条路径）。 */
export interface CancelSourceDeps {
  apiSend: typeof apiSend
  refresh?: () => void
  pushError: (msg: string) => void
}

/** 停止书源任务的完整动作：导入与验证的运行卡共用这一条（发起停止 + 失败进瞬态错误层）。 */
export async function stopSourceTask(deps: CancelSourceDeps, jobId: string, t: Translate = zhTranslate): Promise<void> {
  try {
    await deps.apiSend<CancelReceipt>(ROUTES.sourcesJobCancel, bodies.jobCancel(jobId))
    ;(deps.refresh ?? refreshJob)()
  } catch (e) {
    deps.pushError(t('job.cancelFailed', { detail: describeError(e, t) }))
  }
}

/** 旧 Node 半的任务快照可能缺 `cancelled` / `stopRequested` 键：读成 unknown 再判形，缺席按 false。 */
export function jobCancelled(job: JobState): boolean {
  const raw: unknown = job.cancelled
  return raw === true
}

export function jobStopping(job: JobState): boolean {
  const raw: unknown = job.stopRequested
  return raw === true
}

/** 书源验证提交的依赖面（窄接口：三入口的 SettingsDeps 都结构满足；测试注入假实现） */
export interface VerifyDeps {
  /** 提交一轮验证任务（wire 口） */
  startBatchProbeJob: (ids: string[]) => Promise<JobStarted>
  /** 失败反馈（瞬态层） */
  pushError: (msg: string) => void
  /** 催任务读面；缺省 = `refreshJob`（常驻轮询立刻重拉一次，不等下一个 1s 拍） */
  refresh?: () => void
}

/** 书源验证的领域动作：三个入口只表达「验证哪些源」，提交后的编排收在这一处——成功 → 催任务读面
 *  （源列表刷新归任务终态）；失败 → 一处反馈（文案单点 `sources.verify.startFailed`）。
 *  ids 按点击时快照：调用方传进来的数组可能随后变异，POST 载荷不许跟着动。 */
export async function startSourceVerification(
  ids: string[],
  deps: VerifyDeps,
  t: Translate = zhTranslate,
): Promise<void> {
  try {
    await deps.startBatchProbeJob([...ids])
    ;(deps.refresh ?? refreshJob)()
  } catch (e) {
    deps.pushError(t('sources.verify.startFailed', { detail: describeError(e, t) }))
  }
}

export async function fetchJobStatus(): Promise<JobState | null> {
  return (await apiGet<JobEnvelope<JobState>>(ROUTES.sourcesJobStatus.path)).job
}

/** 最近一次**已结束**的导入任务：服务端单任务槽被 probe 覆盖后，导入汇总条仍要可看；设置区卸载也不丢。
 *  只存终态帧——运行帧照旧只看常驻镜像，漏读终帧时陈旧历史不得挡在运行卡位置堵住新导入。 */
let lastImportJob: JobState | null = null
export function getLastImportJob(): JobState | null {
  return lastImportJob
}

/** 轮询取数依赖：生产缺省真实现；测试注入假取数 + 假时钟——轮询节拍第一次变得可测。
 *  本地声明而不引 deps.ts 的类型：避免值环。节拍不作为注入格：它的家只有 `STATUS_POLL_MS` 一个。 */
export interface JobStatusDeps {
  fetchJobStatus: () => Promise<JobState | null>
  onProbeFailed?: (detail: string | undefined) => void
}

/** 生产取数依赖：模块级真实现打包——hook 缺省即它，接线零变化 */
const prodJobStatusDeps: JobStatusDeps = { fetchJobStatus }

// ── 任务现场的唯一镜像 ────────────────────────────────────────────────
/** 为什么住模块 store：轮询单实例住在面板之外的常驻状态层，props 传不过去；轮询若住面板内则
 *  切走即停。跨卸载要活的现场走模块级 store，测试有复位口。 */
const jobSurface = createStore<{ job: JobState | null; stale: boolean }>({ job: null, stale: false })
const jobTick = createStore<{ n: number }>({ n: 0 })
const jobOpen = createStore<{ pending: OpenTarget }>({ pending: null })

/** 状态层点击要把用户带去的现场：导入弹层 / 任务卡。 */
export type OpenTarget = 'import' | 'probe' | null

export function useJobSurface(): { job: JobState | null; stale: boolean } {
  return useStore(jobSurface)
}
/** 立刻再取一次（不等下一个节拍）：提交任务后调用，运行卡即刻出现。 */
export function refreshJob(): void {
  jobTick.set({ n: jobTick.get().n + 1 })
}
/** 状态层 → 书源管理区的跨子树信令：点击时记下意图，SettingsSection 取走即清空（不重放）。 */
export function requestJobOpen(kind: Exclude<OpenTarget, null>): void {
  jobOpen.set({ pending: kind })
}
export function useJobOpenRequest(): OpenTarget {
  return useStore(jobOpen).pending
}
export function takeJobOpen(): OpenTarget {
  const p = jobOpen.get().pending
  if (p !== null) jobOpen.set({ pending: null })
  return p
}
/** 测试复位（模块级 store 跨用例存活——同 `resetTransient` / `resetSourceListUi` 先例） */
export function resetJobSurface(): void {
  jobSurface.set({ job: null, stale: false })
  jobTick.set({ n: 0 })
  jobOpen.set({ pending: null })
  lastImportJob = null
}

/** 唯一轮询驱动：挂载即拉 + `STATUS_POLL_MS` 节拍 + `refreshJob()` 立刻重拉；结果写 `jobSurface`。
 *  抖动时保留旧值但如实置 `stale`。任务镜像没有推送、没有身份判据，故读面失败返回「继续看」。
 *  取数走 useLatest ref：deps 若是每 render 新字面量，直接进依赖数组会每帧重启轮询。 */
export function useJobPolling(deps: JobStatusDeps = prodJobStatusDeps): void {
  const { n } = useStore(jobTick)
  const depsRef = useRef(deps)
  depsRef.current = deps
  useEffect(() => {
    let delay = STATUS_POLL_MS
    let idleTicks = 0
    const hidden = (): boolean => typeof document !== 'undefined' && document.visibilityState === 'hidden'
    const nextDelay = (): number =>
      hidden() ? HIDDEN_POLL_MS : idleTicks < IDLE_QUICK_TICKS ? STATUS_POLL_MS : Math.min(delay * 2, IDLE_MAX_POLL_MS)
    const channel = createJobChannel<JobState | null, null>(
      {
        read: async () => depsRef.current.fetchJobStatus(), // 读面：注入 deps 的取数
        apply: (_round, job) => {
          // 顺带喂历史缓存：只收已结束的导入（运行帧归常驻镜像，不进历史）
          if (job !== null && job.kind === 'import' && job.phase !== 'running') lastImportJob = job
          const prev = jobSurface.get()
          // 验证没有导入那样的历史回执。只在首次读到这次失败时提示，避免每拍把已忽略的错误弹回来。
          if (
            job?.kind === 'batch-probe' &&
            job.phase === 'failed' &&
            !jobCancelled(job) &&
            (prev.job?.id !== job.id || prev.job.phase !== 'failed')
          ) {
            depsRef.current.onProbeFailed?.(job.error)
          }
          if (prev.stale || JSON.stringify(prev.job) !== JSON.stringify(job)) jobSurface.set({ job, stale: false })
          idleTicks = job?.phase === 'running' || prev.job?.id !== job?.id ? 0 : idleTicks + 1
          delay = nextDelay()
          return true // 状态镜像永远接着看：这一条没有「终态即停」这一维
        },
        sameRound: () => true, // 没有身份：每一拍读到的都是「此刻的服务端」
        onReadError: () => {
          delay = hidden() ? HIDDEN_POLL_MS : STATUS_POLL_MS
          if (!jobSurface.get().stale) jobSurface.set({ ...jobSurface.get(), stale: true })
          return true // 抖动继续：任务面要显示「连接异常，重试中」，不是就此停摆
        },
      },
      () => delay,
    )
    const onVisibility = (): void => {
      if (!hidden()) refreshJob()
    }
    const canListen = typeof document !== 'undefined'
    if (canListen) document.addEventListener('visibilitychange', onVisibility)
    channel.start(null)
    return () => {
      if (canListen) document.removeEventListener('visibilitychange', onVisibility)
      channel.stop()
    }
  }, [n])
}

/** 标签缺省 zhTranslate：未接 locale 的调用方保持既有中文；有 t 就传——字典是真源。 */
export function jobKindLabel(kind: JobState['kind'], t: Translate = zhTranslate): string {
  return kind === 'import' ? t('job.kind.import') : t('job.kind.probe')
}

const JOB_ISSUE_KEY: Record<JobIssue['kind'], CopyKey> = {
  failed: 'job.issue.failed',
  warning: 'job.issue.warning',
  dup: 'job.issue.dup',
  replaced: 'job.issue.replaced',
}

export function jobIssueLabel(kind: JobIssue['kind'], t: Translate = zhTranslate): string {
  return t(JOB_ISSUE_KEY[kind])
}
