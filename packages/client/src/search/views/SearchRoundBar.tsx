import type { ReactNode } from 'react'
import { useCopy } from '../../copy/index.js'
import { navigate } from '../../app/store.js'
import { dismissSearchRound, useSearchSurface } from '../search-surface.js'

/**
 * 书架头的「本轮搜索」条：退出搜索页之后**唯一**回得去那一轮的入口。
 *
 * 为什么需要它：搜索页是 `route` 里的沉浸流（没有 tab、没有 URL），一退就再也进不去；书架头那个
 * 搜索框只会**提交新一轮**（服务端单槽：新提交即替换旧轮），于是「回到刚才那轮」被实现成
 * 「重打一遍、已搜出的结果作废」。
 *
 * 分工（一处事实一个家）：**还在跑**的那一格归常驻状态层的搜索泳道——任何界面都看得见、停得掉；
 * 这里只管**终态**的那一轮，把「结果还在服务端、点一下就回去」说出来。三种结局各说各的
 * （已搜完 / 已停止 / 中断），一律念成「已搜完」就是把中断读成跑完了。
 *
 * 关闭按**轮次 id** 记（`search-surface.ts` 的 `dismissed`）：下一轮照样出现，不做永久静音位。
 */
export function SearchRoundBar(): ReactNode {
  const t = useCopy()
  const { round, dismissed } = useSearchSurface()
  // 在跑的那一轮不在这里摆（归常驻泳道）：同一份读数摆两处，用户会以为有两条搜索
  if (round === null || round.phase === 'running' || round.id === dismissed) return null
  const text = round.cancelled
    ? t('search.round.recall.stopped', { keyword: round.keyword })
    : round.phase === 'done'
      ? t('search.round.recall.done', { keyword: round.keyword, done: round.done, total: round.total })
      : t('search.round.recall.failed', { keyword: round.keyword, done: round.done })
  return (
    <div data-novel-search-round className="novel-search-round">
      <span className="novel-search-round-text" role="status">
        {text}
      </span>
      {/* 不带 keyword：挂载恢复读服务端那一轮，而不是提交新一轮 */}
      <button className="novel-btn sm" onClick={() => navigate({ name: 'search' })}>
        {t('search.round.recall.open')}
      </button>
      <button
        className="novel-btn sm"
        aria-label={t('search.round.recall.dismiss')}
        onClick={() => dismissSearchRound(round.id)}
      >
        ✕
      </button>
    </div>
  )
}
