import { useEffect, useRef, useState } from 'react'
import { bodies, queries, ROUTES } from '@dsh-novel/shared/wire.js'
import type { JobEnvelope, JobStarted, SearchGroup, SearchJobSnapshot } from '@dsh-novel/shared/wire.js'
import { describeError } from '../app/api.js'
import { zhTranslate } from '../copy/index.js'
import type { Translate } from '../copy/index.js'
import { createJobChannel } from '../app/job-channel.js'
import { JOB_POLL_MS } from '../app/util.js'
import type { JobWatchDeps } from '../app/deps.js'
import { cancelSearchRound, refreshSearchSurface } from './search-surface.js'

/** 大轮次流式派生：超过这个组数后合并 UI 更新（代价随源数平方增长）；终态/换轮/小轮次仍立即落。 */
const COALESCE_AFTER_GROUPS = 16
const COALESCE_MS = 150

/**
 * 浏览器半的「聚合搜索后台任务」接线：提交一轮 → 盯住它 → 按游标累积增量分组。
 *
 * 为什么不在这里跑批：中央座位一次只渲染一个面板，切走即卸载；循环与结果握在 useState 里就
 * 两头丢。批循环与结果持有都在 Node 半，本模块只读：重挂载从 `since=0` 重拉就全回来了。
 * **通道仪式不在这里**（`client/app/job-channel.ts`）；本模块只交轮次语义——累积器、身份判据
 * （`job.id` 与本轮 id）、换轮恢复、大轮次的 UI 合并。
 * **轮次身份与游标不可分开**：服务端单槽 + 数字游标，旧游标读回来的是新轮按旧游标切的片。
 * 回包先过 `sameRound`；不一致即换轮（丢旧累积、`since=0` 重读、重开观察）。旧观察者
 * 在搜索页跟随当前槽；书城只观察自己提交的轮次，失去该轮即收手。
 */

/** 本轮视图态（由服务端快照 + 本地累积得出；`running` 就是 UI 的「还在跑吗」判据） */
export interface SearchRound {
  id: string
  keyword: string
  /** 本轮真实参搜源数（服务端 searchPlan 说了算；首帧之前为 0） */
  total: number
  /** 已完成源数（= 服务端已交付的组数，完成序） */
  done: number
  groups: SearchGroup[]
  running: boolean
  /** 用户按过「停止」：结果保留、只是不再往下搜（文案与红条都据此分叉） */
  cancelled: boolean
}

interface Acc {
  id: string
  keyword: string
  total: number
  running: boolean
  cancelled: boolean
  /** 下一次读取该带的游标（= 已收组数） */
  since: number
  groups: SearchGroup[]
}

function emptyRound(id: string, keyword: string): Acc {
  return { id, keyword, total: 0, running: true, cancelled: false, since: 0, groups: [] }
}

export interface SearchJobView {
  round: SearchRound | null
  /** 停止本轮：服务端立刻进终态并中止在途请求，**已搜出的分组一律保留**。 */
  cancel: () => void
  /** 读面/写面层面的失败——与「某源未响应」（分组里的 error）不同层 */
  error: string | null
  /** 起跑一轮；成功 resolve 本轮 jobId，失败或被后一次提交取代时 resolve null。 */
  submit: (keyword: string) => Promise<string | null>
}

export function useSearchJob(
  deps: JobWatchDeps,
  t: Translate = zhTranslate,
  opts?: {
    /** 默认跟随当前槽。false 只读一次挂载快照，之后只观察和停止自己提交的轮次。 */
    resume?: boolean
  },
): SearchJobView {
  const followSlot = opts?.resume !== false
  const acc = useRef<Acc | null>(null)
  const publishTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pendingPublish = useRef<Acc | null>(null)
  const alive = useRef(true)
  /** 通道是否还活着：**每次现读**。卸载时的写入落在 await 之后，编译器会把同一个流程里的第二次
   *  读收窄成常量。这里只守本模块自己的异步段。 */
  const aliveNow = (): boolean => alive.current
  /** 起跑序号：只有最后一次 `submit` 的回包能 `begin`/报错——否则观察者会被倒回旧轮。 */
  const submitSeq = useRef(0)
  const [round, setRound] = useState<SearchRound | null>(null)
  const [error, setError] = useState<string | null>(null)

  /** 累积器 → 视图态：单点投影，别在多处各拼一份（progress 与 summary 不要各算一份百分比） */
  const setRoundNow = (a: Acc): void => {
    setRound({
      id: a.id,
      keyword: a.keyword,
      total: a.total,
      done: a.since,
      groups: [...a.groups],
      running: a.running,
      cancelled: a.cancelled,
    })
  }

  const clearPublish = (): void => {
    if (publishTimer.current !== null) {
      clearTimeout(publishTimer.current)
      publishTimer.current = null
    }
    pendingPublish.current = null
  }

  const flushPublish = (): void => {
    const pending = pendingPublish.current
    clearPublish()
    if (pending === null) return
    setRoundNow(pending)
  }

  const clearRound = (): void => {
    clearPublish()
    acc.current = null
    setRound(null)
    setError(null)
  }

  const publish = (a: Acc, running: boolean, immediate = false): void => {
    a.running = running
    if (immediate || !running || a.groups.length <= COALESCE_AFTER_GROUPS) {
      clearPublish()
      setRoundNow(a)
      return
    }
    pendingPublish.current = a
    if (publishTimer.current === null) {
      publishTimer.current = setTimeout(flushPublish, COALESCE_MS)
    }
  }

  /** 快照 → 累积 → 视图态。走到这里的一定是本轮的回包；`null` = 服务端连一轮也没有：如实说。 */
  const apply = (a: Acc, job: SearchJobSnapshot | null, immediate = false): boolean => {
    if (job === null) {
      setError(t('search.job.unavailable'))
      publish(a, false)
      return false
    }
    a.keyword = job.keyword
    a.total = job.total
    a.cancelled = job.cancelled
    a.groups.push(...job.added)
    a.since = job.next // 服务端给的游标为准（它可能夹过界）
    const running = job.phase === 'running'
    // 停止不是失败：取消后不挂红条（也不把服务端那句「任务已取消」当错误念给用户）
    setError(running || job.cancelled ? null : (job.error ?? null))
    publish(a, running, immediate)
    return running
  }

  /** 初次恢复和换轮都从零游标开始。整轮基线立即上屏，停止、失败和增量帧使用同一判据。 */
  const installSnapshot = (job: SearchJobSnapshot): Acc | null => {
    const a = emptyRound(job.id, job.keyword)
    acc.current = a
    return apply(a, job, true) ? a : null
  }

  /** 换轮收尾：从 `since=0` 重读服务端当前槽的完整基线，整体替换累积器，交回新 token 重开观察。
   *  快照自带身份，读回来的基线自洽；重读间隙又换轮则下一次身份判据再触发。
   *  返回 `null` = 收手：已卸载 / 本页提交已落地 / 无新轮 / 新轮已终态。 */
  const rebaseline = async (stale: Acc): Promise<Acc | null> => {
    let job: SearchJobSnapshot | null
    try {
      job = (await deps.apiGet<JobEnvelope<SearchJobSnapshot>>(queries.searchJobStatus(0))).job
    } catch (e) {
      if (acc.current !== stale || !aliveNow()) return null
      setError(t('search.job.readFailed', { detail: describeError(e, t) }))
      publish(stale, false)
      return null
    }
    if (!aliveNow() || acc.current !== stale) return null
    if (job === null) {
      // 服务端连新一轮也没了：如实说，不伪装
      setError(t('search.job.unavailable'))
      publish(stale, false)
      return null
    }
    if (!followSlot && job.id !== stale.id) {
      clearRound()
      return null
    }
    return installSnapshot(job)
  }

  /** 通道：timer / SSE 回落 / 撤通道 / 代际归 `job-channel.ts`；本模块只交四件业务面。spec 锚定
   *  首次渲染的闭包（运行中的一轮不随重渲染换代）；`t` 每次调用现读当前 locale。 */
  const [channel] = useState(() =>
    createJobChannel<SearchJobSnapshot, Acc>(
      {
        read: async (a) => (await deps.apiGet<JobEnvelope<SearchJobSnapshot>>(queries.searchJobStatus(a.since))).job,
        subscribe: (a, onFrame, signal) => deps.apiEventStream(queries.searchJobStream(a.since), onFrame, signal),
        apply: (a, job) => apply(a, job),
        sameRound: (a, job) => job.id === a.id,
        regain: (a, reason) => {
          if (followSlot || reason === 'receipt') return rebaseline(a)
          clearRound()
          return Promise.resolve(null)
        },
        onReadError: (a, e) => {
          // 读不到就收手（读不到还转圈只会刷屏）
          if (acc.current !== a || !aliveNow()) return false
          setError(t('search.job.readFailed', { detail: describeError(e, t) }))
          publish(a, false)
          return false
        },
      },
      deps.jobPollMs ?? JOB_POLL_MS,
    ),
  )

  const submit = (keyword: string): Promise<string | null> => {
    const kw = keyword.trim()
    if (kw === '' || !aliveNow()) return Promise.resolve(null)
    const mine = ++submitSeq.current
    if (!followSlot) {
      // 本次提交尚未拿到身份，旧轮的分组、错误与停止权一起撤下。提交自身的失败仍可见。
      channel.stop()
      clearRound()
    }
    return (async () => {
      try {
        const { jobId } = await deps.apiSend<JobStarted>(ROUTES.searchJob, bodies.searchJob(kw))
        refreshSearchSurface() // 任务归服务端，提交页即使已卸载，常驻层仍要立刻读当前槽。
        if (!aliveNow() || mine !== submitSeq.current) return null // 迟到回包：后一次提交已起跑，旧回包不许倒回观察者
        // 提交在飞时挂载恢复也可能已经落地——POST 的结果说了算（新一轮替换上一轮）。
        const next = emptyRound(jobId, kw)
        acc.current = next
        setError(null)
        publish(next, true, true)
        channel.start(next)
        return jobId
      } catch (e) {
        if (!aliveNow() || mine !== submitSeq.current) return null // 迟到的失败不盖住后一次提交的现场
        setError(t('search.job.submitFailed', { detail: describeError(e, t) })) // 服务端没起新轮：上一轮结果照旧可读，不清屏
        return null
      }
    })()
  }

  useEffect(() => {
    const mount = new AbortController()
    alive.current = true // StrictMode 双挂载：上一次卸载置过 false
    void (async () => {
      // 挂载即恢复：本轮结果住在服务端，切走再切回来不该重打一遍
      let job: SearchJobSnapshot | null
      try {
        job = (await deps.apiGet<JobEnvelope<SearchJobSnapshot>>(queries.searchJobStatus(0))).job
      } catch {
        return
      } // 首屏读不到就是没有：静默（真去搜时会再报错）
      if (mount.signal.aborted || job === null || acc.current !== null) return // 提交先回来 → 不覆盖新一轮
      if (!followSlot) {
        // 首次提交后，迟到的恢复快照连提交失败也不能覆盖。只读快照不授予停止权。
        if (submitSeq.current === 0) apply(emptyRound(job.id, job.keyword), job, true)
        return
      }
      const next = installSnapshot(job)
      if (next !== null) channel.start(next)
    })()
    return () => {
      mount.abort()
      alive.current = false // 只停「看」，服务端那轮继续跑
      channel.stop()
      clearPublish()
    }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  const cancel = (): void => {
    const a = acc.current
    if (a === null || !a.running || !round?.running || round.id !== a.id) return
    void cancelSearchRound(deps, round.id, t).then((res) => {
      if (acc.current !== a || !aliveNow() || !a.running) return
      if (!res.ok) setError(res.message)
      else if (!res.cancelled) channel.regain(a)
    })
  }

  return { round, error, submit, cancel }
}
