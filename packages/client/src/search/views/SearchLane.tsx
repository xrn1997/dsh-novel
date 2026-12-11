import type { ReactNode } from 'react'
import { useCopy } from '../../copy/index.js'
import type { SearchRoundBrief } from '../search-surface.js'

/**
 * 常驻状态层里的**搜索泳道**：`shell.overlay` 是插件在宿主任何界面上都说得上话的唯一座位，
 * 所以「还在搜 / 停得掉」这两句话必须从这里说，不能只长在搜索页里（那一页切走即卸载）。
 *
 * 形状：读数是一颗钮（点它回搜索页——`navigate({name:'search'})` 不带 keyword，走挂载恢复而不是
 * 重新提交；带 keyword 会把这一轮顶掉，服务端单槽），兄弟是「停止」钮。两颗平级不嵌套：
 * `button` 里套 `button` 读屏念成「按钮 内含 按钮」，守卫见 `tests/client/ui-system.test.tsx`。
 *
 * 只摆**还在跑**的那一格：终态的一轮归书架头的「本轮搜索」条——常驻泳道若也留着，一次搜索会在
 * 屏幕上留下两块写着同一件事的读数，且要摆到保留期（30 分钟）结束才走。
 */
export function SearchLane({
  round,
  stale,
  onOpen,
  onStop,
}: {
  round: SearchRoundBrief
  /** 读面抖动：最后一帧照摆，但如实标出来（不把旧读数当成现在） */
  stale: boolean
  onOpen: () => void
  onStop: () => void
}): ReactNode {
  const t = useCopy()
  return (
    <div data-novel-search-status className="novel-lane cols-search">
      <button className="novel-lane-main" onClick={onOpen}>
        <span className="novel-muted">{t('search.lane.running', { keyword: round.keyword })}</span>
        <span className="novel-muted">{t('search.lane.counts', { done: round.done, total: round.total })}</span>
        {stale ? <span className="novel-muted">{t('search.lane.stale')}</span> : null}
        <span className="novel-lane-link">{t('status.viewTask')}</span>
      </button>
      <button className="novel-btn sm" onClick={onStop}>
        {t('search.lane.stop')}
      </button>
    </div>
  )
}
