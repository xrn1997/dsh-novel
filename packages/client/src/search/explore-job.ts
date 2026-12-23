import { useCallback, useEffect, useRef, useState } from 'react'
import { bodies, ROUTES } from '@dsh-novel/shared/wire.js'
import type { CancelReceipt, ExploreBook, ExploreSnapshot, JobEnvelope, JobStarted } from '@dsh-novel/shared/wire.js'
import { ApiClientError, describeError } from '../app/api.js'
import { zhTranslate } from '../copy/index.js'
import type { Translate } from '../copy/index.js'
import { createJobChannel } from '../app/job-channel.js'
import { JOB_POLL_MS } from '../app/util.js'
import type { JobWatchDeps } from '../app/deps.js'

/**
 * 浏览器半的「分类浏览轮次」接线：**一轮 = 一个源的一个分类**——提交一轮 →
 * 盯住它 → **整体替换**视图态。
 *
 * 与 `search-job.ts` 的差别：那边是游标增量（客户端累积），这边是全量快照——续页改写 `page`
 * 与 `hasMore` 这些整轮读数，游标装不下，所以不做累积器。身份闸也不是比对：本模块没有可留的
 * 东西，轮到谁就以谁的整帧为准，落到通道接口就是恒真的 `sameRound`。
 * 通道仪式住 `client/app/job-channel.ts`；本模块只交三件策略：整帧替换、恒真身份判据、读失败收手。
 * **续页不是新轮**：`loadMore` 只把同一轮再打一页，零累积的读模型照旧。
 */

/** 本轮视图态（服务端快照的投影）。不带 total/done/failures——那是「一轮打多个源」的读数，
 *  单源下都退化；源身份两条是「这一轮逛的是谁」的唯一说法。 */
export interface ExploreRound {
  id: string
  /** 当前批次号（服务端快照的 `batch`）：停止动作必须带它——重试沿用同一轮 id，批次号才分得开新旧批。
   *  `null` = 批次号未知（旧 Node 快照 / 续页乐观启动中）：停止钮不亮，免得旧停止落错批。 */
  batch: number | null
  sourceId: string
  /** 该源此刻的名字（服务端那一帧带来的；提交后那帧空态还没有它，见 `submit`） */
  sourceName: string
  kind: string
  books: ExploreBook[]
  running: boolean
  /** 本轮被停止（服务端取消）：结果保留、只是不再往下抓。UI 据此说「已停止」而不是「跑完了」——
   *  两者都是 running=false。 */
  cancelled: boolean
  /** 已加载到第几页：服务端说是第几页就是第几页，客户端**不自己加一**。 */
  page: number
  /** 能不能再点「加载更多」：管**显隐**；「正在加载」的禁用态由 `running` 管。 */
  hasMore: boolean
}

export interface ExploreJobView {
  round: ExploreRound | null
  /** 唯一那条错误泳道：读写面失败与快照的 `error` 都落这里，靠文案分辨；
   *  **尤其不许把抓取失败咽成静默的空书单**。 */
  error: string | null
  /** 挂载恢复的读面是否已定（读到轮次 / 没有轮次 / 读失败都算定）。定下来之前 `round` 恒为 null，
   *  调用方要判「这一轮在不在」必须等这个闸：抢在它之前提交会杀掉服务端正持有的那一轮。 */
  restored: boolean
  /** 提交一轮：**两个点名都在 body 里**（源与类）——切源、切类都是再调一次；
   *  服务端按点名走内存快照，重复提交很便宜。 */
  submit: (sourceId: string, kind: string) => void
  /** 把**当前这一轮**再打一页（同一轮 id，客户端不累积）。**409 不是故障**：它只有「此刻没得
   *  可加载」一个意思，照实收掉按钮，不许挂红条；其余失败才有红条。 */
  loadMore: () => void
  /** 停止当前这一轮正在跑的那一批（带快照里的批次号）：服务端立即落终态并中止在途那一页抓取，
   *  已抓到的书单保留。批次号未知时不发（没有可归责的批次）。 */
  cancel: () => void
}

/** 快照 → 视图态的**唯一投影**，导出它：测试要钉的就是这份映射本身。 */
export const toRound = (job: ExploreSnapshot): ExploreRound => ({
  id: job.id,
  batch: batchOf(job),
  sourceId: job.sourceId,
  sourceName: job.sourceName,
  kind: job.kind,
  books: job.books,
  running: job.phase === 'running',
  cancelled: job.cancelled,
  page: job.page,
  hasMore: job.hasMore,
})

/** 旧 Node 半的快照可能缺 `batch` 键：读成 unknown 再判形，缺席按 `null`（该服务端没有带批次的取消语义）。 */
function batchOf(job: ExploreSnapshot): number | null {
  const raw: unknown = job.batch
  return typeof raw === 'number' ? raw : null
}

export function useExploreJob(deps: JobWatchDeps, t: Translate = zhTranslate): ExploreJobView {
  const alive = useRef(true)
  /** 通道是否还活着：**每次现读**——卸载时的写入落在 await 之后，编译器会把同一个流程里的
   *  第二次读收窄成常量。这里只守本模块自己的异步段。 */
  const aliveNow = (): boolean => alive.current
  /** 「本页已经提交过」闸：POST 回包说了算。挂载恢复读到的是**上一轮**快照，后到就会盖掉新轮
   *  刚落下的空帧；提交落地即关闸，恢复读此后一律让位。 */
  const submitted = useRef(false)
  /** 提交请求序号：两次提交重叠时只认最后一次点击的回执，先发后到的旧回执作废。 */
  const submitSeq = useRef(0)
  const roundRef = useRef<ExploreRound | null>(null)
  const [round, setRound] = useState<ExploreRound | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [restored, setRestored] = useState(false)

  /** 同步维护最新轮次 ref：异步回执（cancel / loadMore）在 React 提交渲染前就能认出换轮或终态。 */
  const setRoundSync = useCallback((next: ExploreRound | null): void => {
    roundRef.current = next
    setRound(next)
  }, [])
  const patchRoundSync = useCallback(
    (patch: Partial<ExploreRound>): void => {
      const prev = roundRef.current
      if (prev === null) return
      setRoundSync({ ...prev, ...patch })
    },
    [setRoundSync],
  )

  /** 一帧落地：整体替换 + 判「还要不要继续看」。服务端连一轮都没有 = 没有可显示的结果，如实说 */
  const apply = (job: ExploreSnapshot | null): boolean => {
    if (job === null) {
      setError(t('city.job.unavailable'))
      setRoundSync(null)
      return false
    }
    // 停止不是失败：取消后不挂红条（也不把服务端那句「任务已取消」当错误念给用户）
    setError(job.phase === 'running' || job.cancelled ? null : (job.error ?? null))
    setRoundSync(toRound(job))
    return job.phase === 'running'
  }

  /** 状态读面：通道的地基读与挂载恢复是同一发请求，URL 与空值口径只此一处。 */
  const readStatus = async (): Promise<ExploreSnapshot | null> =>
    (await deps.apiGet<JobEnvelope<ExploreSnapshot>>(ROUTES.exploreListStatus.path)).job ?? null

  /** 通道：timer / SSE 回落 / 撤通道 / 代际归 `job-channel.ts`；本模块只交三件策略。spec 锚定
   *  首次渲染的闭包；`t` 每次调用现读当前 locale（政策见 `copy/index.tsx`）。 */
  const [channel] = useState(() =>
    createJobChannel<ExploreSnapshot, null>(
      {
        read: async () => readStatus(),
        subscribe: (_round, onFrame, signal) => deps.apiEventStream(ROUTES.exploreListStream.path, onFrame, signal),
        apply: (_round, job) => apply(job),
        sameRound: () => true,
        onReadError: (_round, e) => {
          setError(t('city.job.readFailed', { detail: describeError(e, t) }))
          patchRoundSync({ running: false })
          return false
        },
      },
      deps.jobPollMs ?? JOB_POLL_MS,
    ),
  )

  /** 盯住这一轮：通道接管，本轮从推送重开。 */
  const watch = useCallback((): void => {
    channel.start(null)
  }, [channel])

  const submit = useCallback(
    (sourceId: string, kind: string): void => {
      const s = sourceId.trim()
      const k = kind.trim()
      if (s === '' || k === '') return
      const seq = ++submitSeq.current
      void (async () => {
        try {
          const { jobId } = await deps.apiSend<JobStarted>(ROUTES.exploreList, bodies.exploreList(s, k))
          if (!aliveNow() || seq !== submitSeq.current) return // 更晚的提交已发出：旧回执作废
          submitted.current = true // 新轮出生：此后的挂载恢复（读的是上一轮）一律让位
          // 提交返回的 id 就是本轮身份：先落一帧空态再盯（批次号等第一帧回来）。源名留空是诚实的——它住在服务端那一帧里。
          setError(null)
          setRoundSync({
            id: jobId,
            batch: null,
            sourceId: s,
            sourceName: '',
            kind: k,
            page: 1,
            hasMore: false,
            books: [],
            running: true,
            cancelled: false,
          })
          watch()
        } catch (e) {
          if (!aliveNow() || seq !== submitSeq.current) return
          setError(t('city.job.submitFailed', { detail: describeError(e, t) })) // 服务端没起新轮：上一轮结果照旧可读，不清屏
        }
      })()
    },
    [deps, setRoundSync, t, watch],
  )

  /**
   * 把这一轮再打一页。**这是本模块唯一的乐观态**，且只动 `running`（批次号置空等下一帧）：
   * 按下即进「加载中」，否则连点会发两次同样的续页。页码与 `hasMore` 都不本地推——那是服务端的事实。
   * 续页属于点击时的这一轮：请求带轮次 id，换轮后迟到的成功 / 409 / 失败回执一律作废，不碰新轮读数。
   */
  const loadMore = useCallback((): void => {
    const before = roundRef.current
    if (before === null || before.running) return
    const roundId = before.id
    const prevBatch = before.batch
    patchRoundSync({ running: true, batch: null })
    void (async () => {
      try {
        await deps.apiSend<JobStarted>(ROUTES.exploreListMore, bodies.exploreMore(roundId))
        if (!aliveNow()) return
        if (roundRef.current?.id !== roundId) return // 已换轮：这一发续页回执作废，不动新轮通道
        setError(null)
        watch()
      } catch (e) {
        if (!aliveNow()) return
        const latest = roundRef.current
        // 已换轮或已不在「加载中」（例如这轮已被停止）：迟到的 409 / 失败不碰当前读数
        if (latest === null || latest.id !== roundId || !latest.running) return
        if (e instanceof ApiClientError && e.status === 409) {
          // 409 = 「此刻没得可加载」：钮照实收掉，不报红——这一条不是故障，是「到头了」
          patchRoundSync({ running: false, hasMore: false, batch: prevBatch })
          return
        }
        setError(t('city.job.moreFailed', { detail: describeError(e, t) })) // 真失败：红条照说，钮还回来（重试是用户的事）
        patchRoundSync({ running: false, batch: prevBatch })
      }
    })()
  }, [deps, patchRoundSync, t, watch])

  const cancel = useCallback((): void => {
    const current = roundRef.current
    // 只停知道批次号的在跑批次（未知批次号时停止钮不亮）：请求带 jobId + batch，服务端按批次受理
    if (current === null || !current.running || current.batch === null) return
    const { id: jobId, batch } = current
    const stillSame = (): boolean => {
      const latest = roundRef.current
      return latest !== null && latest.id === jobId && latest.batch === batch && latest.running
    }
    void (async () => {
      try {
        await deps.apiSend<CancelReceipt>(ROUTES.exploreListCancel, bodies.exploreCancel(jobId, batch))
        if (!aliveNow() || !stillSame()) return // 同轮已换批（重试）或已终态：旧停止回执作废
        watch()
      } catch (e) {
        if (!aliveNow() || !stillSame()) return
        setError(t('city.job.cancelFailed', { detail: describeError(e, t) }))
      }
    })()
  }, [deps, t, watch])

  useEffect(() => {
    alive.current = true
    // 挂载即恢复：本轮结果住在服务端，切 tab 再回来不该重打一遍
    void (async () => {
      let job: ExploreSnapshot | null
      try {
        job = await readStatus()
      } catch {
        // 首屏读不到就是没有：静默（真去看时会再报错），但闸要落下——否则调用方一直等。
        if (aliveNow()) setRestored(true)
        return
      }
      if (!aliveNow()) return
      if (job !== null && !submitted.current && apply(job)) watch() // 提交先回来 → 不覆盖新一轮
      setRestored(true)
    })()
    return () => {
      alive.current = false // 只停「看」，服务端那轮继续跑
      channel.stop()
    }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  return { round, error, restored, submit, loadMore, cancel }
}
