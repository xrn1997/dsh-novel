import { Icon } from '../../ui/icons.js'
import type { ReactNode } from 'react'
import { useCopy } from '../../copy/index.js'
import { useTransient } from '../../app/transient.js'
import { jobKindLabel } from '../../app/jobs.js'
import { jobPct, ProgressBar } from '../../ui/bits.js'
import type { JobState } from '@dsh-novel/shared/wire.js'

/**
 * 全局状态条（瞬态统一层的呈现端）：错误(红,sticky) > 运行任务 > 成功(自动退场）。
 * **浮层**：absolute 定位、不参与布局（挂载/卸载不顶动区块内容——占布局会把整块顶下去 35px
 * 造成启停闪烁，见 styles/shell.css 的 `.novel-status-bar` 注释）；空闲零占用（无条目无任务不渲染）。
 * 任务泳道保留 data-novel-job-status（smoke 断言）。
 * interface：job（任务现场）+ onOpen（点任务泳道跳转到对应区块）+ children（**额外的泳道**）。
 * 为什么 children 而不是再开一个参数：条子只负责「摆成一条、空了就整块不渲染」这一件事，
 * 别的域（搜索轮次）的读数与动作归它自己那个组件——条子不认识搜索。
 */

/** 泳道形状（栏数 / 弱底 / 光标）归样式类 .novel-lane.cols-*：不要在渲染时用工厂现造
 *  style 对象，否则样式表里搜不到这些规则，改观感要改 JS。 */

export function GlobalStatusBar({
  job,
  stale = false,
  onOpen,
  children,
}: {
  job: JobState | null
  stale?: boolean
  onOpen: () => void
  children?: ReactNode
}): ReactNode {
  const t = useCopy()
  const { entries, dismiss } = useTransient()
  const errors = entries.filter((e) => e.kind === 'error')
  const oks = entries.filter((e) => e.kind === 'ok')
  const running = job !== null && job.phase === 'running'
  const lanes = children ?? null
  if (errors.length === 0 && oks.length === 0 && !running && !stale && lanes === null) return null
  const pct = running ? jobPct(job) : 0
  return (
    <div data-novel-status-bar className="novel-status-bar">
      {stale && (
        <div data-novel-job-stale className="novel-warn novel-lane cols-1">
          {t('status.stale')}
        </div>
      )}
      {errors.map((e) => (
        <div key={e.id} className="novel-err novel-lane cols-err">
          <span>
            <Icon name="warning" size={14} /> {e.label}
          </span>
          <span />
          {e.anchor === undefined ? null : (
            <button
              className="novel-btn sm"
              onClick={() => document.querySelector(e.anchor as string)?.scrollIntoView({ block: 'center' })}
            >
              {t('status.locate')}
            </button>
          )}
          <button className="novel-btn sm" aria-label={t('status.dismissError')} onClick={() => dismiss(e.id)}>
            <Icon name="close" size={12} />
          </button>
        </div>
      ))}
      {running && (
        <button data-novel-job-status className="novel-lane cols-job" onClick={onOpen}>
          <span className="novel-muted">{t('job.progress', { kind: jobKindLabel(job.kind, t) })}</span>
          <span className="novel-muted">{t('job.counts', { done: job.done, total: job.total, pct })}</span>
          {/* 迷你进度条与两区运行卡同源：ProgressBar + jobPct，仅高度覆写 */}
          <ProgressBar pct={pct} label={jobKindLabel(job.kind, t)} />
          <span className="novel-lane-link">{t('status.viewTask')}</span>
        </button>
      )}
      {lanes}
      {oks.map((e) => (
        <div key={e.id} className="novel-ok novel-lane cols-1">
          <Icon name="done" size={14} /> {e.label}
        </div>
      ))}
    </div>
  )
}
