import type { ReactNode } from 'react'
import { useCopy } from '../../copy/index.js'
import { jobKindLabel, jobStopping } from '../../app/jobs.js'
import { jobPct, RunCard } from '../../ui/bits.js'
import type { JobState } from '@dsh-novel/shared/wire.js'

/** 旧 Node 半的在途任务快照可能缺 `review` 键：读成 unknown 再判形，缺席按 0（不把 undefined 上屏，也不从差集猜）。 */
function reviewCountOf(counts: JobState['counts']): number {
  const raw: unknown = counts.review
  return typeof raw === 'number' ? raw : 0
}

/** 批量验证运行卡：kind 分家的「验证」侧——渲染在壳层任务槽（待办箱下方）。
 * 外壳归 bits.RunCard（与 ImportRunCard 共用同一外壳），此处只供文案与 counts。 */
export function ProbeRunCard({ job, onCancel }: { job: JobState; onCancel?: (() => void) | undefined }): ReactNode {
  const t = useCopy()
  const pct = jobPct(job)
  /** 「待复核」读数：只渲染 ok/failed 会把「一批源全进待复核」说成「通过 0 · 失败 0」——卡上必须看得见。
   *  读数走计数面的 `counts.review` 槽（wire 单点）：`issues` 明细有 200 条共用截断上限，按 warning 明细
   *  计数会在大批量系统性少报。`done − ok − failed − review` 是未归类余量（源不存在/沿用结论/源已被替换），
   *  既不冒充待复核，也不当 review 上界。
   *  与列表头状态带的 `stats.review` 不是同一口径：那是全库存量，这是本轮的处置读数。 */
  const recheck = reviewCountOf(job.counts)
  return (
    <RunCard
      kind="probe"
      label={t('job.progress', { kind: jobKindLabel(job.kind, t) })}
      meta={
        <>
          {t('job.counts', { done: job.done, total: job.total, pct })}
          {t('sources.probe.concurrency')}
        </>
      }
      pct={pct}
      onCancel={onCancel}
      stopping={jobStopping(job)}
      counts={
        <>
          <span className="novel-ok">{t('sources.probe.ok', { n: job.counts.ok })}</span>
          <span className="novel-muted">{t('sources.probe.failed', { n: job.counts.failed })}</span>
          {recheck === 0 ? null : <span className="novel-warn">{t('sources.probe.recheck', { n: recheck })}</span>}
        </>
      }
    />
  )
}
