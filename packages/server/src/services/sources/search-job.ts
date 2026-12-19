import { SEARCH_HITS_CAP_PER_SOURCE, SEARCH_JOB_RETENTION_MS } from '@dsh-novel/shared/wire.js'
import type { JobStarted, SearchGroup, SearchJobSnapshot } from '@dsh-novel/shared/wire.js'
import { expiredAfter, HostTie, snapshotProgress } from '../jobs/job-holder.js'
import { RecentJob } from '../jobs/recent-job.js'
import type { RecentHeld } from '../jobs/recent-job.js'

/**
 * 聚合搜索的后台任务：整轮结果由 **Node 半持有**，读面给游标增量。为什么要它：宿主 `conversation.view` 一次只渲染一个，切 tab 即卸载；
 * 在途循环放在浏览器半会随卸载清零、重挂载整轮重打——持有者在 Node 半，「离开界面」就与「任务是否完成」脱钩。
 * 与写任务（导入 / 批量验证）**分槽**：搜索是读、那两个是写，让搜索挡住导入等于惩罚探索动作。代价如实记录：宿主侧可同时存在两条
 * novel 任务，UI 的「任何任务在途即禁用」只管写任务。生命周期同样登记给 `ctx.jobs`（kind `novel-search`）；本模块持有「结果集 + 游标」，
 * 过程行尾缓冲挂在登记给宿主的那根线上（`HostTie`）。宿主任务面板装不下整轮结果——结果与明细仍只在这里。
 */

/** 运行器契约：门面把 `SearchRunner.run` 包进来——持有者不认识门面。返回值一律 `unknown`：整轮结果经 `emit` 收。 */
export type SearchJobRun = (
  emit: (group: SearchGroup) => void,
  /** 协作式取消：运行器每取一个条目查一次；在途请求不撤回（已经打出去就不浪费第二次机会） */
  shouldStop: () => boolean,
) => Promise<unknown>

/** 服务端持有的整轮结果（内部态；跨半只出 `SearchJobSnapshot`，不泄全量 groups） */
interface Held extends RecentHeld {
  keyword: string
  total: number
  startedAt: number
  /** 完成序累积：谁先搜完谁先可见，也是 `since`/`next` 游标的值域 */
  groups: SearchGroup[]
  finishedAt?: number
  error?: string
}

/** 命中截断：内存上限要有主——逐源不截是无上界（站点侧搜索面本就只取首页） */
function capHits(group: SearchGroup): SearchGroup {
  return group.hits.length <= SEARCH_HITS_CAP_PER_SOURCE
    ? group
    : { ...group, hits: group.hits.slice(0, SEARCH_HITS_CAP_PER_SOURCE) }
}

export class SearchJobs extends RecentJob<Held> {
  /** 页面与宿主的停止动作都属于指定轮次。验证和结算同步完成，旧动作不得影响替换后的新轮。 */
  cancelRound(jobId: string, reason?: string): boolean {
    return this.current?.id === jobId && this.cancel(reason)
  }

  /** 提交一轮搜索。**只留最近一轮**：新提交即替换上一轮（在跑的协作式收手），读面立刻指向新一轮，避免两真相同时在场。 */
  start(keyword: string, total: number, run: SearchJobRun): JobStarted {
    const prev = this.current
    const id = this.newId()
    const held: Held = {
      id,
      keyword,
      total,
      startedAt: this.now(),
      groups: [],
      phase: 'running',
      cancelled: false,
      // 宿主登记（机械与顺序都住 `job-holder.ts`）：kind 用 novel-* 前缀与 bash/subagent 分 namespace。
      tie: HostTie.open(this.deps.host, {
        kind: 'novel-search',
        label: `聚合搜索「${keyword}」（${total} 家书源）`,
        // 宿主请求收手即整轮进终态：搜索是读，没有半途写脏的顾虑（理由同 `cancel`）
        onCancel: (reason): void => {
          this.cancelRound(id, reason)
        },
      }),
    }
    this.current = held
    // settleEnd 会同步唤醒 SSE。先切槽，避免把旧轮终态当成最后一帧发出去并关流。
    if (prev?.phase === 'running') {
      this.settleEnd(prev, 'killed', '已被新一轮搜索替换', '任务已被新一轮搜索替换')
    } else {
      this.signal.notify()
    }
    // 同步起跑：`run` 交出的 emit 必须在本函数返回前就在位，否则调用方紧接着 emit 的第一组会丢（被否的写法：`Promise.resolve().then(() => run(...))`）。
    // 每源答话留一行过程行进尾缓冲（没登记宿主即 `tie` 为 null）：行文把「结果条数」与「源状态」分成两轴——status 是源的验证态、不是
    // 本轮结果；条数用 cap 后实际进快照的数，截断时附原始数。单源失败点名 `error.code`；与 snapshot 分工照 ADR-0018 不变。
    const emit = (group: SearchGroup): void => {
      if (held.phase !== 'running') return
      const capped = capHits(group)
      held.groups.push(capped)
      const truncated = group.hits.length > capped.hits.length ? `，原始 ${group.hits.length}` : ''
      held.tie?.note(
        group.error !== undefined
          ? `${group.sourceName}：失败（${group.error.code}）`
          : `${group.sourceName}：${capped.hits.length} 条（源 ${group.status}${truncated}）`,
      )
      this.signal.notify()
    }
    const shouldStop = (): boolean => held.phase !== 'running' // 取消 / 被替换都表现为「不再是本轮的 running」
    let running: Promise<unknown>
    try {
      running = Promise.resolve(run(emit, shouldStop))
    } catch (e) {
      this.settleEnd(held, 'failed', undefined, e instanceof Error ? e.message : String(e))
      return { jobId: held.id }
    }
    void running.then(
      () => {
        this.settleEnd(held, 'completed')
      },
      (e: unknown) => {
        this.settleEnd(held, 'failed', undefined, e instanceof Error ? e.message : String(e))
      },
    )
    return { jobId: held.id }
  }

  /**
   * 读面快照：`since` 之后的增量 + 下一次该带的游标。null 的两种读法要分清：从未提交过；结束后过了保留期——后者绝不返回空 `groups`。
   */
  snapshot(since = 0): SearchJobSnapshot | null {
    const h = this.current
    if (h === null) return null
    if (expiredAfter(h, SEARCH_JOB_RETENTION_MS, this.now())) return null
    const start = Math.max(0, Math.min(since, h.groups.length))
    return {
      id: h.id,
      keyword: h.keyword,
      ...snapshotProgress(h),
      cancelled: h.cancelled,
      total: h.total,
      done: h.groups.length,
      added: h.groups.slice(start),
      next: h.groups.length,
      startedAt: h.startedAt,
    }
  }

  /** 取消当前这轮（宿主 cancel 与 UI 的「取消搜索」都走这条）。返回是否真有个在跑的轮次。刻意**立即结算终态**而不等运行器收手：
   *  搜索是读，读方要的是确定答复；终态后在途请求不再收货。 */
}
