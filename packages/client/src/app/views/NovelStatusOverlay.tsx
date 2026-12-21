import type { ReactNode } from 'react'
import { useMemo } from 'react'
import { prodDeps } from '../deps.js'
import type { SettingsDeps } from '../deps.js'
import { requestJobOpen, useJobPolling, useJobSurface } from '../jobs.js'
import { useCopy } from '../../copy/index.js'
import { navigate, routeStore, useStore } from '../store.js'
import { usePanelMounted } from '../panel-presence.js'
import {
  cancelSearchRound,
  createSearchRoundReader,
  searchSurface,
  useSearchPolling,
  useSearchSurface,
} from '../../search/search-surface.js'
import type { SearchPollDeps } from '../../search/search-surface.js'
import { SearchLane } from '../../search/views/SearchLane.js'
import { NovelStyles, STATUS_CSS } from '../../styles.js'
import { GlobalStatusBar } from '../../sources/views/SettingsStatusBar.js'

/**
 * 常驻状态层：注册在宿主 `shell.overlay`（root 作用域、list 基数、官方明写「a badge, a toast
 * stack or a status pill all belong here」），做的事只有一件——把「任务还在跑 / 出了错」这句话
 * 在**任何界面**都说得出口。
 *
 * 为什么不能住在小说视图里：中央呈现座位一次只渲染一个面板（`main` keyed 槽按侧栏选中渲染），
 * 住在面板内的状态条一切就没了，而任务其实在服务端照跑——那时「任务在服务端继续」这句
 * 文案就只在人坐着不动时成立。
 * 轮询单实例也一起搬到这里：它是这份现场的唯一读者与写者（`useJobPolling` → `jobSurface`），
 * 视图环内的书源管理区只读镜像，不再各自轮询。
 *
 * **两条任务槽各一路轮询**（`ADR-0018` 的分槽）：写槽（导入 / 批量验证）读 `jobSurface`，读槽
 * （聚合搜索）读 `searchSurface`。搜索这一路过去只活在搜索页里，退出那一页就既看不见也停不掉；
 * 搜索页是 `route` 里的沉浸流、没有 tab 也没有 URL，重进书架的搜索框又只会提交新一轮（服务端
 * 单槽，新提交即替换）——于是「回去」被实现成「重打一遍」。这一路搬上来之后，「还在搜 + 停」在
 * 宿主任何界面都说得出口；「终态那一轮回不回得去」归书架头的「本轮搜索」条（它只读镜像）。
 *
 * 点击任务泳道是跨子树动作（overlay 与小说视图不同分支）：记一次意图 + 路由去书源管理，
 * `SettingsSection` 消费意图（开弹层 / 滚到任务卡）。不靠 querySelector 隔空点钮。
 * 但面板树只在宿主选中「小说」时才挂载（`main` keyed 槽按侧栏选中渲染）——意图与路由备好后
 * 还要把面板带到前台（`focusPanel`，接线层转宿主 `layout.selectPanel`），否则用户停在宿主
 * 别的界面上点击毫无可见效果。搜索泳道的「点此查看」同理：`navigate({name:'search'})` 把
 * 小说视图切到搜索页（**不带 keyword**，走挂载恢复而不是重新提交），再把面板带到前台。
 *
 * 样式层与 token 锚点**必须自带**，不能借小说视图那份：本层与视图不同分支，切到「对话」tab 即
 * 视图卸载、样式层随之消失——不给锚点则状态条剥成裸文字、`z-index` 落空。`--novel-*` 定义
 * 在 `.novel-root, [data-novel-scope]` 上，overlay 子树没有 `.novel-root` 祖先 ⇒ 不给
 * `data-novel-scope` 就整棵取不到值（同「独立挂载点自带样式层」的 `SettingsSection` 先例）。
 */
export function NovelStatusOverlay({
  deps = prodDeps,
  searchDeps,
  focusPanel,
}: {
  deps?: SettingsDeps
  /** 搜索轮的读面（缺省 = 本层 deps 的 apiGet，生产走真 wire；测试注入假读面与节拍） */
  searchDeps?: SearchPollDeps
  focusPanel: () => void
}): ReactNode {
  const t = useCopy()
  useJobPolling({
    fetchJobStatus: deps.fetchJobStatus,
    onProbeFailed: (detail) =>
      deps.pushError(t('sources.verify.failed', { detail: detail ?? t('common.unknownError') })),
  })
  // 读面按 deps.apiGet 现造一次：reader 自带游标，每个 render 新建就等于每秒重拉全量
  const searchPoll = useMemo<SearchPollDeps>(
    () => searchDeps ?? { readRound: createSearchRoundReader({ apiGet: deps.apiGet }) },
    [searchDeps, deps.apiGet],
  )
  useSearchPolling(searchPoll)
  const { job, stale } = useJobSurface()
  const { round: searchRound, stale: searchStale } = useSearchSurface()
  const { route } = useStore(routeStore)
  const panelMounted = usePanelMounted()
  const onOpen = (): void => {
    if (job === null) return
    requestJobOpen(job.kind === 'import' ? 'import' : 'probe')
    navigate({ name: 'sources' })
    focusPanel()
  }
  const onStopSearch = (): void => {
    if (searchRound === null) return
    // 停止不是失败（终态仍留结果）：失败只报「没停成」这一句，不把本轮结果也一并清掉
    void cancelSearchRound(deps, searchRound.id, t).then((res) => {
      const current = searchSurface.get().round
      if (!res.ok && current?.id === searchRound.id && current.phase === 'running') deps.pushError(res.message)
    })
  }
  // 已经站在搜索页就不摆：那一页自己就是现场，两块读数和两颗「停止」会互相打架。
  // 「站在搜索页」= 面板还在宿主 `main` 槽里；面板被切走后 route 仍保留 search，不能据此收泳道。
  const onSearchPage = panelMounted && route.name === 'search'
  const searchLane =
    searchRound !== null && searchRound.phase === 'running' && !onSearchPage ? (
      <SearchLane
        round={searchRound}
        stale={searchStale}
        onOpen={() => {
          navigate({ name: 'search' })
          focusPanel()
        }}
        onStop={onStopSearch}
      />
    ) : null
  return (
    <div data-novel-shell-status data-novel-scope className="novel-shell-status">
      <NovelStyles css={STATUS_CSS} />
      <GlobalStatusBar job={job} stale={stale} onOpen={onOpen}>
        {searchLane}
      </GlobalStatusBar>
    </div>
  )
}
