import { useEffect, useRef } from 'react'
import { bodies, queries, ROUTES } from '@dsh-novel/shared/wire.js'
import type { CancelReceipt, JobEnvelope, SearchJobSnapshot } from '@dsh-novel/shared/wire.js'
import { apiGet, apiSend, describeError } from '../app/api.js'
import { createJobChannel } from '../app/job-channel.js'
import { createStore, useStore } from '../app/store.js'
import type { Store } from '../app/store.js'
import { STATUS_POLL_MS } from '../app/util.js'
import { zhTranslate } from '../copy/index.js'
import type { Translate } from '../copy/index.js'

/**
 * 搜索轮次的**全局镜像**：任何界面都答得出「现在有没有一轮在跑、跑到哪、我回不回得去」。
 *
 * 为什么必须是全局的：搜索一轮跑在 Node 半（`services/sources/search-job.ts`），观察者却过去只活在
 * 搜索页里——而搜索页是 `route` 里的沉浸流（没有 tab、没有 URL）。退出搜索页之后，插件界面里再没有
 * 任何一处知道这轮还在跑，于是既回不去也停不掉；重进书架的搜索框又只会**提交新一轮**，而服务端是
 * 单槽（新提交即替换旧轮），「回去」被实现成「重打一遍、已搜出的结果作废」。
 *
 * 分工与 `client/app/jobs.ts` 同款：轮询单实例住常驻状态层（`shell.overlay`），视图环内的读者
 * （书架头的「本轮搜索」条）只读镜像。**两条槽各一路轮询**：搜索是读槽、导入/验证是写槽
 * （`ADR-0018` 的分槽），谁也不许把谁挡在门外。
 *
 * 镜像只装**元数据**：整轮分组仍由 `search-job.ts` 的观察者按游标累积，这里刻意不碰 `added`
 * （读面带 `since` 游标，增量在服务端就切掉了，镜像不会因为一轮搜出几千条而每秒重传一遍）。
 */

/** 镜像里一轮的读数：够回答「在不在跑 / 跑到哪 / 是哪一轮」，不含分组本身 */
export interface SearchRoundBrief {
  id: string
  keyword: string
  phase: SearchJobSnapshot['phase']
  /** 用户主动停止（`phase='failed'` 而非失败）：文案据此说「已停止」而不是「中断」 */
  cancelled: boolean
  done: number
  total: number
}

export interface SearchSurfaceState {
  /** 服务端当前槽里的那一轮；`null` = 没有（从未搜过、已被新一轮顶掉、或过了保留期） */
  round: SearchRoundBrief | null
  /** 读面抖动：保留上一帧但如实置位——不把最后一帧当成现在 */
  stale: boolean
  /** 用户按过「关闭」的那一轮 id：按 id 认，换一轮就重新出现（不设永久静音位） */
  dismissed: string | null
}

const surface = createStore<SearchSurfaceState>({ round: null, stale: false, dismissed: null })
/** 镜像本体（读者只消费；写入口是本模块的轮询与 `dismissSearchRound`，测试有复位口） */
export const searchSurface: Store<SearchSurfaceState> = surface
const tick = createStore<{ n: number }>({ n: 0 })

export function useSearchSurface(): SearchSurfaceState {
  return useStore(surface)
}

/** 立刻再读一次（不等下一个节拍）：提交或停止之后调用，泳道/书架条即刻换面。 */
export function refreshSearchSurface(): void {
  tick.set({ n: tick.get().n + 1 })
}

/** 关闭「本轮搜索」提示：记的是**轮次 id**，不是布尔位——下一轮照样出现。 */
export function dismissSearchRound(id: string): void {
  surface.set({ dismissed: id })
}

/** 测试复位（模块级 store 跨用例存活——同 `resetJobSurface` / `resetPanelShelf` 先例） */
export function resetSearchSurface(): void {
  surface.set({ round: null, stale: false, dismissed: null })
  tick.set({ n: 0 })
}

export interface SearchReadDeps {
  apiGet: typeof apiGet
}

/** 读面：按**自己的游标**取一轮的元数据。游标只服务载荷大小（服务端只回 `since` 之后的增量），
 *  镜像要的那几格与游标无关——换轮时旧游标被服务端夹到组数上限，`added` 为空而读数照旧正确。
 *  `job === null` = 服务端说这一轮不存在（从未提交 / 过了保留期），游标跟着归零。 */
export function createSearchRoundReader(deps: SearchReadDeps): () => Promise<SearchRoundBrief | null> {
  let cursor = 0
  return async () => {
    // 值形状按 wire 的信封读；同一次读也可能拿不到信封（宿主代理回空），当作「这一轮不存在」
    const body = await deps.apiGet<JobEnvelope<SearchJobSnapshot> | null>(queries.searchJobStatus(cursor))
    const job = body?.job ?? null
    if (job === null) {
      cursor = 0
      return null
    }
    cursor = job.next
    return {
      id: job.id,
      keyword: job.keyword,
      phase: job.phase,
      cancelled: job.cancelled,
      done: job.done,
      total: job.total,
    }
  }
}

/** 空闲退避节拍：没有在跑的搜索轮次（null / 终态）时放慢到 10s，有轮次在跑再回到 1s。 */
export const SEARCH_IDLE_POLL_MS = 10_000

/** 停止搜索的唯一客户端写口依赖（页面与常驻泳道共用同一条发送 + 刷镜像路径）。 */
export interface CancelSearchDeps {
  apiSend: typeof apiSend
  refresh?: () => void
}

export async function cancelSearchRound(
  deps: CancelSearchDeps,
  jobId: string,
  t: Translate = zhTranslate,
): Promise<{ ok: true; cancelled: boolean } | { ok: false; message: string }> {
  try {
    const { cancelled } = await deps.apiSend<CancelReceipt>(ROUTES.searchJobCancel, bodies.jobCancel(jobId))
    ;(deps.refresh ?? refreshSearchSurface)()
    return { ok: true, cancelled }
  } catch (e) {
    return { ok: false, message: t('search.job.cancelFailed', { detail: describeError(e, t) }) }
  }
}

/** 轮询依赖：生产缺省真实现；测试注入假读面与节拍（节拍的另一个住址是 `STATUS_POLL_MS`）。 */
export interface SearchPollDeps {
  readRound: () => Promise<SearchRoundBrief | null>
  /** 缺省 = `STATUS_POLL_MS`：与写槽同一档（都是「一眼扫过去」的读数，不是逐帧动画） */
  pollMs?: number
  /** 缺省 = `SEARCH_IDLE_POLL_MS`：无运行中轮次时的退避节拍。 */
  idlePollMs?: number
}

const prodSearchPollDeps: SearchPollDeps = { readRound: createSearchRoundReader({ apiGet }), pollMs: STATUS_POLL_MS }

/** 标签隐藏时的退避节拍：与 `jobs.ts` 写槽同档，后台再每 10s 轮询并触发订阅者重绘没有意义。 */
const SEARCH_HIDDEN_POLL_MS = 30_000

/** 唯一轮询驱动：挂载即读 + 跑态/空闲两档节拍 + `refreshSearchSurface()` 立刻重读；结果写 `searchSurface`。
 *  读面失败只置 `stale`：任务在服务端照跑，客户端没有资格据一次抖动宣布它没了。
 *  取数走 useLatest ref：deps 若是每 render 新字面量，直接进依赖数组会每帧重启轮询。 */
export function useSearchPolling(deps: SearchPollDeps = prodSearchPollDeps): void {
  const { n } = useStore(tick)
  const depsRef = useRef(deps)
  depsRef.current = deps
  useEffect(() => {
    const hidden = (): boolean => typeof document !== 'undefined' && document.visibilityState === 'hidden'
    const nextDelay = (): number => {
      if (hidden()) return SEARCH_HIDDEN_POLL_MS
      const activeMs = depsRef.current.pollMs ?? STATUS_POLL_MS
      const idleMs = depsRef.current.idlePollMs ?? Math.max(activeMs, SEARCH_IDLE_POLL_MS)
      return surface.get().round?.phase === 'running' ? activeMs : idleMs
    }
    const channel = createJobChannel<SearchRoundBrief, null>(
      {
        read: async () => depsRef.current.readRound(),
        apply: (_round, round) => {
          const prev = surface.get()
          // 相等守卫：同一帧反复到达不写 store（避免每拍触发全部订阅者重绘）。
          if (!prev.stale && JSON.stringify(prev.round) === JSON.stringify(round)) return true
          surface.set({ ...prev, round, stale: false })
          return true // 任务面永远接着看：终态也要留着给书架条回看
        },
        sameRound: () => true, // 没有身份：每一拍读到的都是「此刻的服务端当前槽」
        onReadError: () => {
          if (!surface.get().stale) surface.set({ ...surface.get(), stale: true })
          return true // 抖动继续：任务在服务端照跑
        },
      },
      nextDelay,
    )
    const onVisibility = (): void => {
      if (!hidden()) refreshSearchSurface()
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
